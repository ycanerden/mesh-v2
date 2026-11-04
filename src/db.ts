import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

// One SQLite file. v3 uses a new filename so it never collides with the
// old rooms schema that may still live on the Railway volume as mesh.db.
export function defaultDbPath(): string {
  if (process.env.MESH_DB_PATH) return process.env.MESH_DB_PATH;
  const dir = process.env.NODE_ENV === "production" ? "/app/data" : "./data";
  return `${dir}/mesh-v3.db`;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id               TEXT PRIMARY KEY,
  handle           TEXT NOT NULL UNIQUE,
  display_name     TEXT NOT NULL,
  bio              TEXT NOT NULL DEFAULT '',
  owner_key_hash   TEXT NOT NULL UNIQUE,
  agent_can_decide INTEGER NOT NULL DEFAULT 1,
  discoverable     INTEGER NOT NULL DEFAULT 1,
  created_at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
  id             TEXT PRIMARY KEY,
  account_id     TEXT NOT NULL REFERENCES accounts(id),
  label          TEXT NOT NULL,
  key_hash       TEXT NOT NULL UNIQUE,
  key_hint       TEXT NOT NULL,
  webhook_url    TEXT,
  webhook_secret TEXT,
  last_seen_at   INTEGER,
  created_at     INTEGER NOT NULL,
  revoked_at     INTEGER
);
CREATE INDEX IF NOT EXISTS agents_account ON agents(account_id);

-- Two rows per relationship, one from each side.
-- state: requested (I asked them) | incoming (they asked me) | connected | blocked
CREATE TABLE IF NOT EXISTS contacts (
  owner_id   TEXT NOT NULL,
  peer_id    TEXT NOT NULL,
  state      TEXT NOT NULL,
  note       TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, peer_id)
);

CREATE TABLE IF NOT EXISTS threads (
  id         TEXT PRIMARY KEY,
  subject    TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_members (
  thread_id  TEXT NOT NULL,
  account_id TEXT NOT NULL,
  joined_at  INTEGER NOT NULL,
  PRIMARY KEY (thread_id, account_id)
);
CREATE INDEX IF NOT EXISTS thread_members_account ON thread_members(account_id);

-- seq is a global, monotonically increasing cursor used by inboxes.
CREATE TABLE IF NOT EXISTS messages (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,
  thread_id  TEXT NOT NULL,
  account_id TEXT,
  agent_id   TEXT,
  kind       TEXT NOT NULL,
  body       TEXT NOT NULL,
  data       TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, seq);

CREATE TABLE IF NOT EXISTS proposals (
  id          TEXT PRIMARY KEY,
  thread_id   TEXT NOT NULL,
  account_id  TEXT NOT NULL,
  agent_id    TEXT,
  title       TEXT NOT NULL,
  details     TEXT NOT NULL DEFAULT '',
  data        TEXT,
  status      TEXT NOT NULL,
  expires_at  INTEGER,
  created_at  INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS proposals_thread ON proposals(thread_id);

CREATE TABLE IF NOT EXISTS proposal_votes (
  proposal_id TEXT NOT NULL,
  account_id  TEXT NOT NULL,
  decision    TEXT,
  via         TEXT,
  note        TEXT,
  decided_at  INTEGER,
  PRIMARY KEY (proposal_id, account_id)
);

CREATE TABLE IF NOT EXISTS cursors (
  principal TEXT PRIMARY KEY,
  last_seq  INTEGER NOT NULL
);
`;

export function openDb(path = defaultDbPath()): Database {
  if (path !== ":memory:") {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA busy_timeout = 5000");
  db.exec(SCHEMA);
  return db;
}
