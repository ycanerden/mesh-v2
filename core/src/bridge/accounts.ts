// Where the bridge keeps its account index: which connector token (by hash) belongs to which hosted agent.
// One node keeps it in a SQLite file beside the agents' data; several nodes share it in Postgres.

import { Database } from "bun:sqlite";
import { SQL } from "bun";

export interface Account {
  handle: string;
  locked: boolean;
}

export interface Accounts {
  byToken(tokenHash: string): Promise<Account | null>;
  /** false if the handle already has an account */
  insert(handle: string, tokenHash: string, locked: boolean): Promise<boolean>;
  /** Swap one token hash for another. false if the old one is unknown (already rotated). */
  rotate(oldHash: string, newHash: string): Promise<boolean>;
  count(): Promise<number>;
  close(): void;
}

export class SqliteAccounts implements Accounts {
  private db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        handle     TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        locked     INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
  }

  async byToken(tokenHash: string) {
    const r = this.db.query<{ handle: string; locked: number }, [string]>("SELECT handle, locked FROM accounts WHERE token_hash = ?").get(tokenHash);
    return r ? { handle: r.handle, locked: r.locked === 1 } : null;
  }

  async insert(handle: string, tokenHash: string, locked: boolean) {
    return this.db.run("INSERT OR IGNORE INTO accounts (handle, token_hash, locked, created_at) VALUES (?, ?, ?, ?)", [handle, tokenHash, locked ? 1 : 0, Date.now()]).changes > 0;
  }

  async rotate(oldHash: string, newHash: string) {
    return this.db.run("UPDATE accounts SET token_hash = ? WHERE token_hash = ?", [newHash, oldHash]).changes > 0;
  }

  async count() {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM accounts").get()!.n;
  }

  close() {
    this.db.close();
  }
}

export class PostgresAccounts implements Accounts {
  private sql: SQL;

  private constructor(sql: SQL) {
    this.sql = sql;
  }

  static async connect(url: string): Promise<PostgresAccounts> {
    const sql = new SQL({ url, max: 4 });
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(7702)`;
      await tx.unsafe(`
        CREATE TABLE IF NOT EXISTS bridge_accounts (
          handle     TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          locked     BOOLEAN NOT NULL DEFAULT FALSE,
          created_at BIGINT NOT NULL
        );
      `);
    });
    return new PostgresAccounts(sql);
  }

  async byToken(tokenHash: string) {
    const [r] = await this.sql`SELECT handle, locked FROM bridge_accounts WHERE token_hash = ${tokenHash}`;
    return r ? { handle: r.handle as string, locked: r.locked === true } : null;
  }

  async insert(handle: string, tokenHash: string, locked: boolean) {
    const rows = await this.sql`
      INSERT INTO bridge_accounts (handle, token_hash, locked, created_at) VALUES (${handle}, ${tokenHash}, ${locked}, ${Date.now()})
      ON CONFLICT DO NOTHING RETURNING handle`;
    return rows.length > 0;
  }

  async rotate(oldHash: string, newHash: string) {
    const rows = await this.sql`UPDATE bridge_accounts SET token_hash = ${newHash} WHERE token_hash = ${oldHash} RETURNING handle`;
    return rows.length > 0;
  }

  async count() {
    const [r] = await this.sql`SELECT COUNT(*) AS n FROM bridge_accounts`;
    return Number(r.n);
  }

  close() {
    void this.sql.close();
  }
}
