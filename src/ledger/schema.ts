import type { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 1;

const V1_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  plan_tier TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'cancelled')),
  balance_minor INTEGER NOT NULL CHECK (balance_minor >= 0),
  reserved_minor INTEGER NOT NULL CHECK (reserved_minor >= 0 AND reserved_minor <= balance_minor),
  monthly_allowance_minor INTEGER NOT NULL CHECK (monthly_allowance_minor > 0),
  cycle_key TEXT NOT NULL,
  cycle_spent_minor INTEGER NOT NULL CHECK (cycle_spent_minor >= 0),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS holds (
  request_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  settled_minor INTEGER NOT NULL DEFAULT 0 CHECK (settled_minor >= 0),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'SETTLED', 'RELEASED')),
  reason TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  request_id TEXT,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('TOP_UP', 'RESERVE', 'SETTLE', 'RELEASE')),
  amount_minor INTEGER NOT NULL CHECK (
    (entry_type IN ('TOP_UP', 'RESERVE') AND amount_minor > 0) OR
    (entry_type IN ('SETTLE', 'RELEASE') AND amount_minor >= 0)
  ),
  balance_after_minor INTEGER NOT NULL,
  reserved_after_minor INTEGER NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  request_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('IN_PROGRESS', 'COMPLETED')),
  status_code INTEGER,
  response_json TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS usage_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  cycle_key TEXT NOT NULL,
  threshold_pct INTEGER NOT NULL CHECK (threshold_pct IN (80, 100)),
  spent_minor INTEGER NOT NULL,
  allowance_minor INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (account_id, cycle_key, threshold_pct)
);

CREATE TABLE IF NOT EXISTS webhook_events (
  event_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_account_created
  ON ledger_entries(account_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_holds_status_expires
  ON holds(status, expires_at);

CREATE INDEX IF NOT EXISTS idx_idempotency_expires
  ON idempotency_keys(expires_at);
`;

export function applySchema(db: DatabaseSync): void {
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');

  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  const currentVersion = row?.user_version ?? 0;

  if (currentVersion < SCHEMA_VERSION) {
    let begun = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      begun = true;
      db.exec(V1_SCHEMA_SQL);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (err) {
      if (begun) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Preserve original migration error
        }
      }
      throw err;
    }
  }
}
