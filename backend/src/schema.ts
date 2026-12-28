import { createEventHistoryView } from './history.ts';

// Schema and migrations as released: existing databases depend on this SQL staying verbatim.
export const SCHEMA = [
  "CREATE TABLE notes (\n    id INTEGER PRIMARY KEY AUTOINCREMENT,\n    text TEXT NOT NULL,\n    state TEXT NOT NULL CHECK (state IN ('active', 'in_progress', 'done', 'removed')),\n    created_at TEXT NOT NULL,\n    updated_at TEXT NOT NULL\n)",
  "CREATE TABLE events (\n    id INTEGER PRIMARY KEY AUTOINCREMENT,\n    note_id INTEGER NOT NULL REFERENCES notes(id),\n    action TEXT NOT NULL CHECK (\n        action IN ('add', 'start', 'reset', 'done', 'rm', 'restore', 'import')\n    ),\n    previous_state TEXT,\n    state TEXT NOT NULL,\n    occurred_at TEXT NOT NULL\n)",
  "CREATE TABLE imports (source TEXT PRIMARY KEY, imported_at TEXT NOT NULL, note_count INTEGER NOT NULL)"
];
export const MIGRATION_2 = [
  "CREATE TABLE notes_v2 (\n    id INTEGER PRIMARY KEY AUTOINCREMENT,\n    text TEXT NOT NULL,\n    state TEXT NOT NULL CHECK (state IN ('active', 'in_progress', 'done', 'removed')),\n    created_at TEXT NOT NULL,\n    updated_at TEXT NOT NULL\n)",
  "CREATE TABLE events_v2 (\n    id INTEGER PRIMARY KEY AUTOINCREMENT,\n    note_id INTEGER NOT NULL REFERENCES notes_v2(id),\n    action TEXT NOT NULL CHECK (\n        action IN ('add', 'start', 'reset', 'done', 'rm', 'restore', 'import')\n    ),\n    previous_state TEXT,\n    state TEXT NOT NULL,\n    occurred_at TEXT NOT NULL\n)",
  "INSERT INTO notes_v2 SELECT * FROM notes",
  "INSERT INTO events_v2 SELECT * FROM events",
  "UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'notes'), 0)) WHERE name = 'notes_v2'",
  "UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0)) WHERE name = 'events_v2'",
  "DROP TABLE events",
  "DROP TABLE notes",
  "ALTER TABLE notes_v2 RENAME TO notes",
  "ALTER TABLE events_v2 RENAME TO events"
];
export const MIGRATION_3 = [
  "ALTER TABLE notes ADD COLUMN tag TEXT",
  "CREATE TABLE events_v3 (\n    id INTEGER PRIMARY KEY AUTOINCREMENT,\n    note_id INTEGER NOT NULL REFERENCES notes(id),\n    action TEXT NOT NULL CHECK (\n        action IN ('add', 'start', 'reset', 'done', 'rm', 'restore', 'import', 'edit', 'tag')\n    ),\n    previous_state TEXT,\n    state TEXT NOT NULL,\n    occurred_at TEXT NOT NULL,\n    text TEXT NOT NULL,\n    previous_text TEXT,\n    tag TEXT,\n    previous_tag TEXT\n)",
  "INSERT INTO events_v3(id, note_id, action, previous_state, state, occurred_at, text) SELECT e.id, e.note_id, e.action, e.previous_state, e.state, e.occurred_at, n.text FROM events e JOIN notes n ON n.id = e.note_id",
  "UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0)) WHERE name = 'events_v3'",
  "DROP TABLE events",
  "ALTER TABLE events_v3 RENAME TO events"
];
export const MIGRATION_4 = [
  "CREATE TABLE notes_v4 (\n        id INTEGER PRIMARY KEY AUTOINCREMENT,\n        text TEXT NOT NULL,\n        state TEXT NOT NULL CHECK (\n            state IN ('active', 'in_progress', 'done', 'removed', 'scheduled')\n        ),\n        created_at TEXT NOT NULL,\n        updated_at TEXT NOT NULL,\n        tag TEXT,\n        remind_at TEXT,\n        CHECK ((state = 'scheduled') = (remind_at IS NOT NULL))\n    )",
  "CREATE TABLE events_v4 (\n        id INTEGER PRIMARY KEY AUTOINCREMENT,\n        note_id INTEGER NOT NULL REFERENCES notes_v4(id),\n        action TEXT NOT NULL CHECK (\n            action IN ('add', 'start', 'reset', 'done', 'rm', 'restore', 'import',\n                       'edit', 'tag', 'schedule', 'remind')\n        ),\n        previous_state TEXT,\n        state TEXT NOT NULL,\n        occurred_at TEXT NOT NULL,\n        text TEXT NOT NULL,\n        previous_text TEXT,\n        tag TEXT,\n        previous_tag TEXT,\n        remind_at TEXT,\n        previous_remind_at TEXT\n    )",
  "INSERT INTO notes_v4 SELECT *, NULL FROM notes",
  "INSERT INTO events_v4 SELECT *, NULL, NULL FROM events",
  "UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'notes'), 0)) WHERE name = 'notes_v4'",
  "UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0)) WHERE name = 'events_v4'",
  "DROP TABLE events",
  "DROP TABLE notes",
  "ALTER TABLE notes_v4 RENAME TO notes",
  "ALTER TABLE events_v4 RENAME TO events",
  "CREATE INDEX scheduled_times ON notes(remind_at) WHERE state = 'scheduled'"
];
export const MIGRATION_5 = [
  "CREATE TABLE tags (name TEXT PRIMARY KEY NOT NULL)",
  "INSERT OR IGNORE INTO tags(name) SELECT DISTINCT tag FROM notes WHERE tag IS NOT NULL"
];
export const MIGRATION_6 = [
  "ALTER TABLE notes ADD COLUMN agent_notes TEXT NOT NULL DEFAULT '{}'",
  "CREATE TABLE events_v6 (\n        id INTEGER PRIMARY KEY AUTOINCREMENT,\n        note_id INTEGER NOT NULL REFERENCES notes(id),\n        action TEXT NOT NULL CHECK (\n            action IN ('add', 'start', 'reset', 'done', 'rm', 'restore', 'import',\n                       'edit', 'tag', 'schedule', 'remind', 'agent')\n        ),\n        previous_state TEXT,\n        state TEXT NOT NULL,\n        occurred_at TEXT NOT NULL,\n        text TEXT NOT NULL,\n        previous_text TEXT,\n        tag TEXT,\n        previous_tag TEXT,\n        remind_at TEXT,\n        previous_remind_at TEXT,\n        agent_notes TEXT NOT NULL DEFAULT '{}',\n        previous_agent_notes TEXT NOT NULL DEFAULT '{}'\n    )",
  "INSERT INTO events_v6 SELECT *, '{}', '{}' FROM events",
  "UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0)) WHERE name = 'events_v6'",
  "DROP TABLE events",
  "ALTER TABLE events_v6 RENAME TO events",
  "CREATE TABLE agent_selections (cwd TEXT PRIMARY KEY, note_id INTEGER NOT NULL REFERENCES notes(id))"
];
export const MIGRATION_7 = [
  "ALTER TABLE tags ADD COLUMN default_folder TEXT"
];
export const MIGRATION_8 = [
  "ALTER TABLE notes ADD COLUMN pi_sessions TEXT NOT NULL DEFAULT '[]'"
];

// An incompatible, unreleased agent prototype used 10. Neither build should
// mistake the other's database for its own.
export function migrateAgentTasks(db: import('node:sqlite').DatabaseSync) {
  db.exec(`
    ALTER TABLE notes ADD COLUMN agent_status TEXT CHECK (
      agent_status IS NULL OR
      (agent_status='assigned' AND state='active') OR
      (agent_status IN ('working','needs_input','complete') AND state='in_progress')
    );
    ALTER TABLE notes ADD COLUMN agent_report TEXT;
    ALTER TABLE notes ADD COLUMN agent_feedback TEXT;
    ALTER TABLE notes ADD COLUMN agent_accepted INTEGER NOT NULL DEFAULT 0
      CHECK (agent_accepted=0 OR (agent_accepted=1 AND state='done'));
    ALTER TABLE notes ADD COLUMN agent_origin TEXT CHECK (agent_origin='agent');
    ALTER TABLE notes ADD COLUMN creator_session TEXT CHECK (creator_session IS NULL OR agent_origin IS NOT NULL);
    ALTER TABLE notes ADD COLUMN related_task_id INTEGER REFERENCES notes(id)
      CHECK (related_task_id IS NULL OR (agent_origin IS NOT NULL AND id<>related_task_id));
    PRAGMA user_version=11;
  `);
}

export function migrateDispatch(db: import('node:sqlite').DatabaseSync) {
  db.exec(`
    CREATE TABLE agent_limits (
      singleton INTEGER PRIMARY KEY CHECK (singleton=1),
      max_parallel INTEGER NOT NULL CHECK (max_parallel>0)
    );
    INSERT INTO agent_limits VALUES (1,3);
    CREATE TABLE agent_dispatches (
      note_id INTEGER PRIMARY KEY REFERENCES notes(id),
      launch_id TEXT NOT NULL UNIQUE,
      manager_session TEXT,
      revision TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('launching','launched','uncertain')),
      pi_session_id TEXT UNIQUE
    );
    PRAGMA user_version=12;
  `);
}

// Feedback survives handoff and later edits. Only an actual reply, never a
// replacement's change request, should wake the original dispatcher.
export function migrateQueue(db: import('node:sqlite').DatabaseSync) {
  db.exec(`
    ALTER TABLE agent_dispatches ADD COLUMN reply_revision TEXT;
    ALTER TABLE agent_limits ADD COLUMN capacity_epoch INTEGER NOT NULL DEFAULT 0;
    PRAGMA user_version=13;
  `);
}

// Review outlives the dispatch reservation. Never reconstruct a launch from
// historical session IDs for tasks already in review before this migration.
export function migrateReviews(db: import('node:sqlite').DatabaseSync) {
  db.exec(`
    CREATE TABLE agent_reviews (
      note_id INTEGER PRIMARY KEY REFERENCES notes(id),
      launch_id TEXT NOT NULL UNIQUE,
      pi_session_id TEXT NOT NULL
    );
    PRAGMA user_version=14;
  `);
}

// Prior completions cannot reliably be classified from the current note.
export function migrateCompletionKind(db: import('node:sqlite').DatabaseSync) {
  db.exec(`
    ALTER TABLE events ADD COLUMN completion_kind TEXT CHECK (
      completion_kind IS NULL OR
      (action='done' AND state='done' AND completion_kind IN ('normal','accepted','forced'))
    );
    DROP VIEW event_history;
  `);
  createEventHistoryView(db, true);
  db.exec('PRAGMA user_version=15');
}

// Keep the report out of every task view until the watcher confirms all merges.
export function migratePendingReviews(db: import('node:sqlite').DatabaseSync) {
  db.exec(`
    CREATE TABLE pending_reviews (
      note_id INTEGER PRIMARY KEY REFERENCES notes(id),
      report TEXT
    );
    PRAGMA user_version=16;
  `);
}

// `ready` is set only when a task's completion finishes the step before it, and
// cleared by the one start that follows, so no client can start a task twice.
export function migrateChains(db: import('node:sqlite').DatabaseSync) {
  db.exec(`
    CREATE TABLE chains (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE chain_tasks (
      note_id INTEGER PRIMARY KEY REFERENCES notes(id),
      chain_id INTEGER NOT NULL REFERENCES chains(id),
      step INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('waiting','ready','started','failed')),
      error TEXT CHECK ((error IS NOT NULL) = (status='failed'))
    );
    CREATE INDEX chain_steps ON chain_tasks(chain_id,step);
    PRAGMA user_version=17;
  `);
}

export function migrateToEight(db: import('node:sqlite').DatabaseSync, version: number) {
  // SCHEMA already includes migration 2.
  const steps = [version === 0 ? SCHEMA : MIGRATION_2, MIGRATION_3, MIGRATION_4, MIGRATION_5, MIGRATION_6, MIGRATION_7, MIGRATION_8];
  for (const step of steps.slice(Math.max(0, version - 1))) for (const sql of step) db.exec(sql);
  db.exec('PRAGMA user_version = 8');
}
