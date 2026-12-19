/**
 * Database schema (DDL) and the allowlist the validator checks every mutation against.
 *
 * Application tables are in 3NF and use UUID primary keys so rows created on different nodes
 * while partitioned never collide. Defaults such as created_at are filled in by the origin node
 * before replication, so every replica stores the same literal value.
 */

export const SCHEMA_VERSION = 1;

export const APP_DDL = `
CREATE TABLE IF NOT EXISTS categories (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
  id          TEXT PRIMARY KEY,
  category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
  name        TEXT NOT NULL,
  sku         TEXT NOT NULL UNIQUE,
  price       REAL NOT NULL CHECK (price > 0),
  stock       INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_category ON items(category_id);

CREATE TABLE IF NOT EXISTS suppliers (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,
  contact_email TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS item_suppliers (
  item_id     TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  PRIMARY KEY (item_id, supplier_id)
);
CREATE INDEX IF NOT EXISTS idx_item_suppliers_supplier ON item_suppliers(supplier_id);
`;

export const SYSTEM_DDL = `
CREATE TABLE IF NOT EXISTS node_meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- Append-only replication ledger. status is 'applied' or 'rejected' (delivered in causal
-- order but refused by local validation, e.g. a concurrent UNIQUE collision).
CREATE TABLE IF NOT EXISTS mesh_log (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_id        TEXT NOT NULL UNIQUE,
  operation    TEXT NOT NULL,
  table_name   TEXT NOT NULL,
  row_data     TEXT NOT NULL,
  vector_clock TEXT NOT NULL,
  peer_id      TEXT NOT NULL,
  origin_ts    TEXT NOT NULL,
  applied_at   TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'applied',
  task_id      TEXT,
  origin_seq   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mesh_log_peer ON mesh_log(peer_id, origin_seq);
CREATE TRIGGER IF NOT EXISTS mesh_log_no_update BEFORE UPDATE ON mesh_log
  BEGIN SELECT RAISE(ABORT, 'mesh_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS mesh_log_no_delete BEFORE DELETE ON mesh_log
  BEGIN SELECT RAISE(ABORT, 'mesh_log is append-only'); END;

CREATE TABLE IF NOT EXISTS vector_clock (
  node_id TEXT PRIMARY KEY,
  counter INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mesh_conflicts (
  id           TEXT PRIMARY KEY,
  detected_at  TEXT NOT NULL,
  tx_id        TEXT NOT NULL,
  peer_id      TEXT NOT NULL,
  table_name   TEXT NOT NULL,
  operation    TEXT NOT NULL,
  row_data     TEXT NOT NULL,
  vector_clock TEXT NOT NULL,
  reason       TEXT NOT NULL,
  resolved     INTEGER NOT NULL DEFAULT 0,
  resolution   TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id                TEXT PRIMARY KEY,
  origin_node       TEXT NOT NULL,
  prompt            TEXT NOT NULL,
  status            TEXT NOT NULL,
  revision          INTEGER NOT NULL DEFAULT 1,
  plan_source       TEXT,
  plan_summary      TEXT,
  plan_hash         TEXT,
  risk_level        TEXT,
  risk_reasons      TEXT,
  requires_approval INTEGER NOT NULL DEFAULT 1,
  decided_by        TEXT,
  decision_note     TEXT,
  executor_node     TEXT,
  error             TEXT,
  result            TEXT,
  model_latency_ms  INTEGER,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  planned_at        TEXT,
  decided_at        TEXT,
  started_at        TEXT,
  completed_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at);

CREATE TABLE IF NOT EXISTS task_steps (
  task_id     TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  idx         INTEGER NOT NULL,
  operation   TEXT NOT NULL,
  table_name  TEXT NOT NULL,
  op          TEXT NOT NULL,
  before      TEXT,
  description TEXT,
  status      TEXT NOT NULL DEFAULT 'pending',
  error       TEXT,
  tx_id       TEXT,
  PRIMARY KEY (task_id, idx)
);

-- Tamper-evident audit trail: each row hashes the previous one; triggers forbid edits.
CREATE TABLE IF NOT EXISTS audit_events (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  id        TEXT NOT NULL UNIQUE,
  ts        TEXT NOT NULL,
  node_id   TEXT NOT NULL,
  actor     TEXT NOT NULL,
  action    TEXT NOT NULL,
  task_id   TEXT,
  details   TEXT,
  prev_hash TEXT NOT NULL,
  hash      TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_events
  BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_events
  BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;

CREATE TABLE IF NOT EXISTS agent_events (
  id          TEXT PRIMARY KEY,
  ts          TEXT NOT NULL,
  node_id     TEXT NOT NULL,
  role        TEXT NOT NULL,
  type        TEXT NOT NULL,
  task_id     TEXT,
  message     TEXT NOT NULL,
  data        TEXT,
  received_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_events_ts ON agent_events(ts);
CREATE INDEX IF NOT EXISTS idx_agent_events_task ON agent_events(task_id);

CREATE TABLE IF NOT EXISTS peers (
  node_id    TEXT PRIMARY KEY,
  peer_id    TEXT,
  name       TEXT,
  role       TEXT,
  api_url    TEXT,
  info       TEXT,
  first_seen TEXT NOT NULL,
  last_seen  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_calls (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  ts                TEXT NOT NULL,
  model             TEXT NOT NULL,
  purpose           TEXT NOT NULL,
  task_id           TEXT,
  attempt           INTEGER NOT NULL,
  ok                INTEGER NOT NULL,
  latency_ms        INTEGER NOT NULL,
  prompt_tokens     INTEGER,
  completion_tokens INTEGER,
  error             TEXT
);

CREATE TABLE IF NOT EXISTS replication_metrics (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         TEXT NOT NULL,
  tx_id      TEXT NOT NULL,
  from_node  TEXT NOT NULL,
  outcome    TEXT NOT NULL,
  latency_ms REAL,
  queued_ms  REAL
);
`;

/**
 * Allowlist used by the validator and the planner context. Only these tables, columns and
 * operations can ever reach SQL; identifiers in SQL statements come from here, never from input.
 */
export const TABLES = {
  categories: {
    label: 'Categories',
    primaryKey: ['id'],
    operations: ['INSERT', 'UPDATE', 'DELETE'],
    lookupColumns: ['id', 'name'],
    columns: {
      id: { type: 'uuid', generated: true },
      name: { type: 'text', required: true, unique: true, maxLength: 120 },
      description: { type: 'text', maxLength: 500 },
      created_at: { type: 'timestamp', generated: true, readOnly: true },
    },
    referencedBy: [{ table: 'items', column: 'category_id', onDelete: 'RESTRICT' }],
  },
  items: {
    label: 'Items',
    primaryKey: ['id'],
    operations: ['INSERT', 'UPDATE', 'DELETE'],
    lookupColumns: ['id', 'sku', 'name', 'category_id'],
    columns: {
      id: { type: 'uuid', generated: true },
      category_id: { type: 'uuid', required: true, references: { table: 'categories', column: 'id' } },
      name: { type: 'text', required: true, maxLength: 160 },
      sku: { type: 'text', required: true, unique: true, pattern: /^[A-Za-z0-9._-]{1,40}$/ },
      price: { type: 'number', required: true, exclusiveMin: 0, max: 1_000_000_000 },
      stock: { type: 'integer', min: 0, max: 1_000_000_000, default: 0 },
      created_at: { type: 'timestamp', generated: true, readOnly: true },
    },
    referencedBy: [{ table: 'item_suppliers', column: 'item_id', onDelete: 'CASCADE' }],
  },
  suppliers: {
    label: 'Suppliers',
    primaryKey: ['id'],
    operations: ['INSERT', 'UPDATE', 'DELETE'],
    lookupColumns: ['id', 'name'],
    columns: {
      id: { type: 'uuid', generated: true },
      name: { type: 'text', required: true, unique: true, maxLength: 160 },
      contact_email: { type: 'email', maxLength: 200 },
      created_at: { type: 'timestamp', generated: true, readOnly: true },
    },
    referencedBy: [{ table: 'item_suppliers', column: 'supplier_id', onDelete: 'CASCADE' }],
  },
  item_suppliers: {
    label: 'Item suppliers',
    primaryKey: ['item_id', 'supplier_id'],
    operations: ['INSERT', 'DELETE'],
    lookupColumns: ['item_id', 'supplier_id'],
    columns: {
      item_id: { type: 'uuid', required: true, references: { table: 'items', column: 'id' } },
      supplier_id: { type: 'uuid', required: true, references: { table: 'suppliers', column: 'id' } },
    },
    referencedBy: [],
  },
};

export const TABLE_NAMES = Object.keys(TABLES);

/** Compact schema description handed to the planner model. Kept short for a 1.5B model. */
export const PLANNER_SCHEMA_TEXT = `categories(name TEXT unique required, description TEXT)
items(name TEXT required, sku TEXT unique required, price NUMBER >0 required, stock INTEGER >=0, category TEXT = category name)
suppliers(name TEXT unique required, contact_email TEXT)
item_suppliers(item_sku TEXT, supplier TEXT = supplier name)`;
