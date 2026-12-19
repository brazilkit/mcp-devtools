import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Schema migrations. Append a new entry to change the schema; never edit ones
 * that have shipped. `PRAGMA user_version` records which ones are applied.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mode TEXT NOT NULL,
    client TEXT,
    server TEXT,
    protocol_version TEXT,
    upstream TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    end_reason TEXT,
    pid INTEGER,
    parent_id TEXT
  );
  CREATE INDEX sessions_name_started ON sessions(name, started_at);

  CREATE TABLE exchanges (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    session_name TEXT NOT NULL,
    seq INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    direction TEXT NOT NULL,
    method TEXT NOT NULL,
    rpc_id TEXT,
    tool TEXT,
    status TEXT NOT NULL,
    duration_ms REAL,
    request TEXT NOT NULL,
    response TEXT,
    preview TEXT,
    result_preview TEXT,
    error TEXT,
    truncated INTEGER NOT NULL DEFAULT 0,
    request_bytes INTEGER NOT NULL,
    response_bytes INTEGER,
    origin TEXT NOT NULL DEFAULT 'live',
    replay_of TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX exchanges_session_ts ON exchanges(session_id, ts);
  CREATE INDEX exchanges_ts ON exchanges(ts);
  CREATE INDEX exchanges_tool ON exchanges(tool);

  CREATE TABLE events (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    session_name TEXT NOT NULL,
    seq INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    direction TEXT,
    method TEXT,
    level TEXT,
    data TEXT
  );
  CREATE INDEX events_session_ts ON events(session_id, ts);

  -- Append-only feed the panel polls to learn about new/updated rows across processes.
  CREATE TABLE changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    exchange_id TEXT,
    kind TEXT NOT NULL
  );
  CREATE INDEX changes_seq ON changes(seq);
  `,
];

export type DB = DatabaseSync;

export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  // Several proxy processes (one per tapped server) may write at once.
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
}

function migrate(db: DatabaseSync): void {
  const target = MIGRATIONS.length;
  for (;;) {
    const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
    const current = row.user_version;
    if (current >= target) {
      return;
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(MIGRATIONS[current]!);
      db.exec(`PRAGMA user_version = ${current + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      // Another process may have raced us to the same migration.
      const after = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      if (after > current) {
        continue;
      }
      throw err;
    }
  }
}
