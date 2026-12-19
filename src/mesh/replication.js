/**
 * Causal replication engine.
 *
 *  - commitLocal(): validates and applies concrete operations in one SQLite transaction,
 *    increments this node's clock entry once per operation and appends each to mesh_log.
 *    Returns envelopes for the caller to publish after the transaction commits.
 *  - processEnvelope(): Algorithm 1 — duplicate suppression, causal hold-back, validation,
 *    atomic apply + ledger append, then draining of newly deliverable envelopes.
 *  - sync request/response: anti-entropy catch-up (Proposition 3).
 *
 * Deviation from Algorithm 1 as printed: an envelope that is causally ready but fails local
 * validation (e.g. a concurrent UNIQUE collision) is recorded as status 'rejected' and still
 * advances the sender's clock entry. Otherwise every later envelope from that sender would wait
 * in the hold-back queue forever. The rejected row is written to mesh_conflicts.
 */
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { validateOperation } from '../db/validator.js';
import { applyOperation } from '../db/sql.js';
import { nowIso, parseJson } from '../db/database.js';
import { isDeliverable, isStale } from './vector-clock.js';

export class ValidationFailure extends Error {
  constructor(errors, index = null) {
    super(errors.map((e) => e.message).join('; '));
    this.code = 'VALIDATION_FAILED';
    this.errors = errors;
    this.index = index;
  }
}

const MAX_HOLDBACK = 10_000;
const SYNC_BATCH = 1_000;

export class Replicator extends EventEmitter {
  constructor({ db, nodeId, logger }) {
    super();
    this.db = db;
    this.nodeId = nodeId;
    this.logger = logger;
    this.holdback = new Map(); // tx_id -> { envelope, queuedAt }
    this.stmts = {
      clock: db.prepare('SELECT node_id, counter FROM vector_clock'),
      setClock: db.prepare(
        'INSERT INTO vector_clock(node_id, counter) VALUES (?, ?) ON CONFLICT(node_id) DO UPDATE SET counter = excluded.counter',
      ),
      hasTx: db.prepare('SELECT 1 FROM mesh_log WHERE tx_id = ?'),
      log: db.prepare(`INSERT INTO mesh_log
        (tx_id, operation, table_name, row_data, vector_clock, peer_id, origin_ts, applied_at, status, task_id, origin_seq)
        VALUES (@tx_id, @operation, @table_name, @row_data, @vector_clock, @peer_id, @origin_ts, @applied_at, @status, @task_id, @origin_seq)`),
      conflict: db.prepare(`INSERT INTO mesh_conflicts
        (id, detected_at, tx_id, peer_id, table_name, operation, row_data, vector_clock, reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      metric: db.prepare(
        'INSERT INTO replication_metrics(ts, tx_id, from_node, outcome, latency_ms, queued_ms) VALUES (?, ?, ?, ?, ?, ?)',
      ),
      peersInLog: db.prepare('SELECT DISTINCT peer_id FROM mesh_log'),
      deltaForPeer: db.prepare('SELECT * FROM mesh_log WHERE peer_id = ? AND origin_seq > ? ORDER BY origin_seq LIMIT ?'),
    };
  }

  getClock() {
    return Object.fromEntries(this.stmts.clock.all().map((r) => [r.node_id, r.counter]));
  }

  /**
   * Validate + apply + log, inside the caller's transaction if there is one. Throws
   * ValidationFailure (whole batch rolls back) when any operation is invalid.
   * @returns {object[]} envelopes to publish once the outer transaction has committed
   */
  commitLocalInTransaction(operations, { taskId = null, onApplied } = {}) {
    const envelopes = [];
    operations.forEach((operation, index) => {
      const check = validateOperation(this.db, operation);
      if (!check.ok) throw new ValidationFailure(check.errors, index);
      applyOperation(this.db, operation);
      const clock = this.getClock();
      clock[this.nodeId] = (clock[this.nodeId] ?? 0) + 1;
      this.stmts.setClock.run(this.nodeId, clock[this.nodeId]);
      const envelope = {
        type: 'TRANSACTION',
        tx_id: randomUUID(),
        origin: this.nodeId,
        ts: nowIso(),
        clock,
        op: operation,
        task_id: taskId,
      };
      this.stmts.log.run(toLogRow(envelope, 'applied', envelope.ts));
      envelopes.push(envelope);
      onApplied?.(envelope, index);
    });
    return envelopes;
  }

  commitLocal(operations, options = {}) {
    const envelopes = this.db.transaction(() => this.commitLocalInTransaction(operations, options))();
    for (const envelope of envelopes) this.emit('committed', envelope);
    return envelopes;
  }

  /** Algorithm 1. Returns 'duplicate' | 'stale' | 'queued' | 'applied' | 'conflict' | 'invalid'. */
  processEnvelope(envelope, { queuedAt = null } = {}) {
    if (!isEnvelope(envelope)) return 'invalid';
    if (envelope.origin === this.nodeId) return 'duplicate';
    if (this.stmts.hasTx.get(envelope.tx_id)) return 'duplicate';

    const local = this.getClock();
    if (!isDeliverable(envelope.clock, local, envelope.origin)) {
      if (isStale(envelope.clock, local, envelope.origin)) return 'stale';
      if (!this.holdback.has(envelope.tx_id)) {
        if (this.holdback.size >= MAX_HOLDBACK) {
          this.logger?.warn('Hold-back queue full; dropping envelope', envelope.tx_id);
          return 'invalid';
        }
        this.holdback.set(envelope.tx_id, { envelope, queuedAt: Date.now() });
        this.emit('queued', envelope, this.holdback.size);
      }
      return 'queued';
    }

    const outcome = this.#deliver(envelope, queuedAt);
    this.#drain();
    return outcome;
  }

  #deliver(envelope, queuedAt) {
    const appliedAt = nowIso();
    let outcome = 'applied';
    let reason = null;
    try {
      this.db.transaction(() => {
        const check = validateOperation(this.db, envelope.op);
        if (!check.ok) throw new ValidationFailure(check.errors);
        applyOperation(this.db, envelope.op);
        this.stmts.log.run(toLogRow(envelope, 'applied', appliedAt));
        this.stmts.setClock.run(envelope.origin, envelope.clock[envelope.origin]);
      })();
    } catch (error) {
      outcome = 'conflict';
      reason = error.message;
      this.db.transaction(() => {
        this.stmts.log.run(toLogRow(envelope, 'rejected', appliedAt));
        this.stmts.setClock.run(envelope.origin, envelope.clock[envelope.origin]);
        this.stmts.conflict.run(
          randomUUID(),
          appliedAt,
          envelope.tx_id,
          envelope.origin,
          envelope.op.table,
          envelope.op.op,
          JSON.stringify(rowData(envelope.op)),
          JSON.stringify(envelope.clock),
          reason,
        );
      })();
    }

    const latency = Date.now() - Date.parse(envelope.ts);
    this.stmts.metric.run(
      appliedAt,
      envelope.tx_id,
      envelope.origin,
      outcome,
      Number.isFinite(latency) ? latency : null,
      queuedAt ? Date.now() - queuedAt : null,
    );
    this.emit(outcome === 'applied' ? 'applied' : 'conflict', envelope, reason);
    return outcome;
  }

  #drain() {
    let progressed = true;
    while (progressed && this.holdback.size > 0) {
      progressed = false;
      const local = this.getClock();
      for (const [txId, { envelope, queuedAt }] of this.holdback) {
        if (this.stmts.hasTx.get(txId) || isStale(envelope.clock, local, envelope.origin)) {
          this.holdback.delete(txId);
          progressed = true;
          break;
        }
        if (isDeliverable(envelope.clock, local, envelope.origin)) {
          this.holdback.delete(txId);
          this.#deliver(envelope, queuedAt);
          progressed = true;
          break;
        }
      }
    }
  }

  holdbackSummary() {
    return [...this.holdback.values()].map(({ envelope, queuedAt }) => ({
      tx_id: envelope.tx_id,
      origin: envelope.origin,
      seq: envelope.clock[envelope.origin],
      table: envelope.op.table,
      operation: envelope.op.op,
      waiting_ms: Date.now() - queuedAt,
    }));
  }

  buildSyncRequest() {
    return { type: 'SYNC_REQUEST', from: this.nodeId, clock: this.getClock(), ts: nowIso() };
  }

  /** Proposition 3: every ledger entry whose origin counter exceeds the requester's clock. */
  buildSyncResponse(request) {
    const clock = request?.clock ?? {};
    const entries = [];
    for (const { peer_id } of this.stmts.peersInLog.all()) {
      if (entries.length >= SYNC_BATCH) break;
      const rows = this.stmts.deltaForPeer.all(peer_id, clock[peer_id] ?? 0, SYNC_BATCH - entries.length);
      for (const row of rows) entries.push(fromLogRow(row));
    }
    return { type: 'SYNC_RESPONSE', from: this.nodeId, to: request.from, entries, ts: nowIso() };
  }

  applySyncResponse(response) {
    const counts = { applied: 0, conflict: 0, duplicate: 0, queued: 0, stale: 0, invalid: 0 };
    const entries = [...(response.entries ?? [])].sort(
      (a, b) => (a.clock?.[a.origin] ?? 0) - (b.clock?.[b.origin] ?? 0),
    );
    for (const envelope of entries) counts[this.processEnvelope(envelope)] += 1;
    return counts;
  }
}

function isEnvelope(e) {
  return (
    e &&
    typeof e.tx_id === 'string' &&
    typeof e.origin === 'string' &&
    e.clock &&
    typeof e.clock === 'object' &&
    Number.isInteger(e.clock[e.origin]) &&
    e.op &&
    typeof e.op.table === 'string'
  );
}

const rowData = (op) => ({ key: op.key ?? null, data: op.data ?? null });

function toLogRow(envelope, status, appliedAt) {
  return {
    tx_id: envelope.tx_id,
    operation: envelope.op.op,
    table_name: envelope.op.table,
    row_data: JSON.stringify(rowData(envelope.op)),
    vector_clock: JSON.stringify(envelope.clock),
    peer_id: envelope.origin,
    origin_ts: envelope.ts,
    applied_at: appliedAt,
    status,
    task_id: envelope.task_id ?? null,
    origin_seq: envelope.clock[envelope.origin],
  };
}

export function fromLogRow(row) {
  const { key, data } = parseJson(row.row_data, {});
  const op = { op: row.operation, table: row.table_name };
  if (key) op.key = key;
  if (data) op.data = data;
  return {
    type: 'TRANSACTION',
    tx_id: row.tx_id,
    origin: row.peer_id,
    ts: row.origin_ts,
    clock: parseJson(row.vector_clock, {}),
    op,
    task_id: row.task_id,
  };
}
