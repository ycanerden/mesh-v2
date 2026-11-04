import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export function defaultDbPath(): string {
  if (process.env.MESH_DB_PATH) return process.env.MESH_DB_PATH;
  return process.env.NODE_ENV === "production" ? "/app/data/mesh.sqlite" : "./data/mesh.sqlite";
}

const SCHEMA = `
-- A person. Created on first sign-in.
CREATE TABLE IF NOT EXISTS accounts (
  id         TEXT PRIMARY KEY,
  handle     TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  google_sub TEXT UNIQUE,
  email      TEXT,
  created_at INTEGER NOT NULL
);

-- Something that acts for a person: an OAuth-connected app (Claude, ChatGPT,
-- Claude Code) or a bot with an API key. Every message names its agent.
CREATE TABLE IF NOT EXISTS agents (
  id               TEXT PRIMARY KEY,
  account_id       TEXT NOT NULL REFERENCES accounts(id),
  label            TEXT NOT NULL,
  kind             TEXT NOT NULL,            -- oauth | key
  client_id        TEXT,
  token_hash       TEXT NOT NULL UNIQUE,
  token_expires_at INTEGER,
  refresh_hash     TEXT UNIQUE,
  last_seen_at     INTEGER,
  created_at       INTEGER NOT NULL,
  revoked_at       INTEGER
);
CREATE INDEX IF NOT EXISTS agents_account ON agents(account_id);

-- Two rows per pair, one from each side.
-- state: requested (I asked) | incoming (they asked; holds their first message) | connected | blocked
CREATE TABLE IF NOT EXISTS contacts (
  owner_id      TEXT NOT NULL,
  peer_id       TEXT NOT NULL,
  state         TEXT NOT NULL,
  request_text  TEXT,
  request_data  TEXT,
  request_agent TEXT,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (owner_id, peer_id)
);

-- One conversation per set of people, like a chat app.
CREATE TABLE IF NOT EXISTS conversations (
  id         TEXT PRIMARY KEY,
  member_key TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  conversation_id TEXT NOT NULL,
  account_id      TEXT NOT NULL,
  PRIMARY KEY (conversation_id, account_id)
);
CREATE INDEX IF NOT EXISTS members_account ON members(account_id);

CREATE TABLE IF NOT EXISTS messages (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  id              TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL,
  account_id      TEXT,
  agent_id        TEXT,
  kind            TEXT NOT NULL,             -- text | proposal | decision | system
  body            TEXT NOT NULL,
  data            TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation_id, seq);

CREATE TABLE IF NOT EXISTS proposals (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  account_id      TEXT NOT NULL,
  agent_id        TEXT,
  title           TEXT NOT NULL,
  details         TEXT NOT NULL,
  data            TEXT,
  status          TEXT NOT NULL,             -- pending | confirmed | declined | cancelled | expired
  expires_at      INTEGER,
  created_at      INTEGER NOT NULL,
  resolved_at     INTEGER
);
CREATE TABLE IF NOT EXISTS votes (
  proposal_id TEXT NOT NULL,
  account_id  TEXT NOT NULL,
  decision    TEXT,
  via         TEXT,
  note        TEXT,
  decided_at  INTEGER,
  PRIMARY KEY (proposal_id, account_id)
);

CREATE TABLE IF NOT EXISTS cursors (
  agent_id TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL
);

-- OAuth 2.1 for MCP clients: dynamic registration, PKCE codes, browser sessions.
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id     TEXT PRIMARY KEY,
  client_name   TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_requests (
  id         TEXT PRIMARY KEY,
  params     TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  account_id     TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT,
  google_sub TEXT,
  email      TEXT,
  name       TEXT,
  expires_at INTEGER NOT NULL
);
`;

export function openDb(path = defaultDbPath()): Database {
  if (path !== ":memory:") {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA busy_timeout = 5000");
  db.exec(SCHEMA);
  return db;
}
