/**
 * Database schema (DDL) and the allowlist the validator checks every mutation against.
 *
 * Application tables are in 3NF and use UUID primary keys so rows created on different nodes
 * while partitioned never collide. Defaults such as created_at are filled in by the origin node
 * before replication, so every replica stores the same literal value.
 */

export const SCHEMA_VERSION = 4;

/** Reasons a stock movement may carry. Sales and waste take stock out; deliveries and returns put it back. */
export const MOVEMENT_REASONS = ['sale', 'delivery', 'correction', 'waste', 'return'];

/** A purchase order is placed (ordered), then either arrives (received) or is called off (cancelled). */
export const ORDER_STATUSES = ['ordered', 'received', 'cancelled'];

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
  reorder_level INTEGER NOT NULL DEFAULT 5 CHECK (reorder_level >= 0),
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

-- Version 3: every stock change is recorded with a reason. Rows are only ever inserted; the
-- resolver pairs each movement with the matching items.stock update, and stock_after is the
-- stock the origin node computed, so every replica stores the same history.
CREATE TABLE IF NOT EXISTS stock_movements (
  id          TEXT PRIMARY KEY,
  item_id     TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  change      INTEGER NOT NULL CHECK (change <> 0),
  reason      TEXT NOT NULL CHECK (reason IN ('sale', 'delivery', 'correction', 'waste', 'return')),
  stock_after INTEGER NOT NULL CHECK (stock_after >= 0),
  note        TEXT,
  occurred_at TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  CHECK (reason = 'correction' OR (reason IN ('sale', 'waste') AND change < 0) OR (reason IN ('delivery', 'return') AND change > 0))
);
CREATE INDEX IF NOT EXISTS idx_stock_movements_item ON stock_movements(item_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_stock_movements_time ON stock_movements(occurred_at);

-- Version 4: purchase orders. An order is placed for one item, then received or cancelled.
-- Receiving it is resolved into this row's update plus a delivery movement, so stock only ever
-- changes through the movement ledger. Orders are kept as a record: a supplier with orders
-- cannot be deleted, and deleting an item removes its orders with it.
CREATE TABLE IF NOT EXISTS purchase_orders (
  id          TEXT PRIMARY KEY,
  item_id     TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  supplier_id TEXT REFERENCES suppliers(id) ON DELETE RESTRICT,
  quantity    INTEGER NOT NULL CHECK (quantity > 0),
  status      TEXT NOT NULL DEFAULT 'ordered' CHECK (status IN ('ordered', 'received', 'cancelled')),
  note        TEXT,
  ordered_at  TEXT NOT NULL,
  closed_at   TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_purchase_orders_item ON purchase_orders(item_id, status);
CREATE INDEX IF NOT EXISTS idx_purchase_orders_supplier ON purchase_orders(supplier_id);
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
-- Row history: every ledger entry for one row, found by the row id in its key or data.
CREATE INDEX IF NOT EXISTS idx_mesh_log_row ON mesh_log(table_name, (COALESCE(json_extract(row_data, '$.key.id'), json_extract(row_data, '$.data.id'))));
CREATE TRIGGER IF NOT EXISTS mesh_log_no_update BEFORE UPDATE ON mesh_log
  BEGIN SELECT RAISE(ABORT, 'mesh_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS mesh_log_no_delete BEFORE DELETE ON mesh_log
  BEGIN SELECT RAISE(ABORT, 'mesh_log is append-only'); END;

CREATE TABLE IF NOT EXISTS vector_clock (
  node_id TEXT PRIMARY KEY,
  counter INTEGER NOT NULL
);

-- The latest repair (conflict resolution) applied to each row. Two resolutions of the same row
-- made at the same time on different nodes end the same way everywhere: the later one wins.
CREATE TABLE IF NOT EXISTS mesh_repairs (
  table_name TEXT NOT NULL,
  row_id     TEXT NOT NULL,
  ts         TEXT NOT NULL,
  origin     TEXT NOT NULL,
  tx_id      TEXT NOT NULL,
  PRIMARY KEY (table_name, row_id)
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
  agent_review      TEXT,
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

-- Agent communication layer: every node stores every conversation it hears on mesh:agents.
CREATE TABLE IF NOT EXISTS agent_conversations (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,            -- plan-review | discussion
  topic       TEXT NOT NULL,
  task_id     TEXT,
  initiator   TEXT NOT NULL,            -- node id
  responder   TEXT NOT NULL,            -- node id
  status      TEXT NOT NULL,            -- open | agreed | disagreed | closed | no-reply | interrupted
  turns       INTEGER NOT NULL DEFAULT 0,
  max_turns   INTEGER NOT NULL,
  outcome     TEXT,                     -- JSON: { summary, request, planVersion, reason }
  revision    INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_conversations_task ON agent_conversations(task_id);

CREATE TABLE IF NOT EXISTS agent_messages (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  turn            INTEGER NOT NULL,
  ts              TEXT NOT NULL,
  from_node       TEXT NOT NULL,
  from_agent      TEXT NOT NULL,
  to_node         TEXT NOT NULL,
  act             TEXT NOT NULL,
  content         TEXT NOT NULL,
  plan            TEXT,                 -- JSON: { version, steps: [{ description, op }], risk }
  meta            TEXT                  -- JSON: think time, model or rules, tool calls, guardrail notes
);
CREATE INDEX IF NOT EXISTS idx_agent_messages_conv ON agent_messages(conversation_id, turn);

-- Long-term memory of this node's own agent (not replicated).
CREATE TABLE IF NOT EXISTS agent_memory (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  ts              TEXT NOT NULL,
  conversation_id TEXT,
  note            TEXT NOT NULL
);

-- Operator accounts for sign-in. Local to this node and never replicated: password hashes do not
-- travel through the mesh. Managed with scripts/operator.mjs.
CREATE TABLE IF NOT EXISTS operators (
  name       TEXT PRIMARY KEY COLLATE NOCASE,
  role       TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
  salt       TEXT NOT NULL,
  hash       TEXT NOT NULL,
  created_at TEXT NOT NULL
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
      reorder_level: { type: 'integer', min: 0, max: 1_000_000_000, default: 5 },
      created_at: { type: 'timestamp', generated: true, readOnly: true },
    },
    referencedBy: [
      { table: 'item_suppliers', column: 'item_id', onDelete: 'CASCADE' },
      { table: 'stock_movements', column: 'item_id', onDelete: 'CASCADE' },
      { table: 'purchase_orders', column: 'item_id', onDelete: 'CASCADE' },
    ],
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
    referencedBy: [
      { table: 'item_suppliers', column: 'supplier_id', onDelete: 'CASCADE' },
      { table: 'purchase_orders', column: 'supplier_id', onDelete: 'RESTRICT' },
    ],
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
  stock_movements: {
    label: 'Stock movements',
    primaryKey: ['id'],
    // A ledger: movements are added, never edited. Deleting an item removes its movements.
    operations: ['INSERT'],
    lookupColumns: ['id', 'item_id', 'reason'],
    columns: {
      id: { type: 'uuid', generated: true },
      item_id: { type: 'uuid', required: true, references: { table: 'items', column: 'id' } },
      change: { type: 'integer', required: true, min: -1_000_000_000, max: 1_000_000_000, notZero: true },
      reason: { type: 'text', required: true, enum: MOVEMENT_REASONS },
      stock_after: { type: 'integer', required: true, min: 0, max: 1_000_000_000 },
      note: { type: 'text', maxLength: 300 },
      occurred_at: { type: 'timestamp', required: true },
      created_at: { type: 'timestamp', generated: true, readOnly: true },
    },
    referencedBy: [],
  },
  purchase_orders: {
    label: 'Purchase orders',
    primaryKey: ['id'],
    // Orders are placed, then received or cancelled. They are kept as a record, not deleted.
    operations: ['INSERT', 'UPDATE'],
    lookupColumns: ['id', 'item_id', 'supplier_id', 'status'],
    columns: {
      id: { type: 'uuid', generated: true },
      item_id: { type: 'uuid', required: true, readOnly: true, references: { table: 'items', column: 'id' } },
      supplier_id: { type: 'uuid', references: { table: 'suppliers', column: 'id' } },
      quantity: { type: 'integer', required: true, min: 1, max: 1_000_000_000 },
      status: { type: 'text', required: true, enum: ORDER_STATUSES },
      note: { type: 'text', maxLength: 300 },
      ordered_at: { type: 'timestamp', required: true },
      closed_at: { type: 'timestamp' },
      created_at: { type: 'timestamp', generated: true, readOnly: true },
    },
    referencedBy: [],
  },
};

export const TABLE_NAMES = Object.keys(TABLES);

/** Compact schema description handed to the planner model. Kept short for a 1.5B model. */
export const PLANNER_SCHEMA_TEXT = `categories(name TEXT unique required, description TEXT)
items(name TEXT required, sku TEXT unique required, price NUMBER >0 required, stock INTEGER >=0, reorder_level INTEGER >=0, category TEXT = category name)
suppliers(name TEXT unique required, contact_email TEXT)
item_suppliers(item_sku TEXT, supplier TEXT = supplier name)
stock_movements(item_sku TEXT, change INTEGER = units in (+) or out (-), reason sale|delivery|correction|waste|return, note TEXT)
purchase_orders(item_sku TEXT, supplier TEXT = supplier name, quantity INTEGER >0, status ordered|received|cancelled)`;
