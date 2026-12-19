/**
 * Tamper-evident audit trail (invariant 9). Rows are append-only (enforced by triggers) and
 * hash-chained: each hash covers the previous hash plus the row's content, so editing the file
 * outside SQLite breaks verify().
 */
import { createHash, randomUUID } from 'node:crypto';
import { nowIso, parseJson } from '../db/database.js';

const GENESIS = '0'.repeat(64);

const hashRow = (prev, row) =>
  createHash('sha256')
    .update(prev)
    .update(JSON.stringify([row.id, row.ts, row.node_id, row.actor, row.action, row.task_id, row.details]))
    .digest('hex');

export class AuditLog {
  constructor({ db, nodeId }) {
    this.db = db;
    this.nodeId = nodeId;
    this.insert = db.prepare(`INSERT INTO audit_events (id, ts, node_id, actor, action, task_id, details, prev_hash, hash)
      VALUES (@id, @ts, @node_id, @actor, @action, @task_id, @details, @prev_hash, @hash)`);
    this.last = db.prepare('SELECT hash FROM audit_events ORDER BY seq DESC LIMIT 1');
  }

  append({ actor = 'system', action, taskId = null, details = null }) {
    const row = {
      id: randomUUID(),
      ts: nowIso(),
      node_id: this.nodeId,
      actor: String(actor).slice(0, 120),
      action,
      task_id: taskId,
      details: details === null ? null : JSON.stringify(details),
    };
    row.prev_hash = this.last.get()?.hash ?? GENESIS;
    row.hash = hashRow(row.prev_hash, row);
    this.insert.run(row);
    return { ...row, details };
  }

  list({ taskId = null, limit = 100 } = {}) {
    const rows = taskId
      ? this.db.prepare('SELECT * FROM audit_events WHERE task_id = ? ORDER BY seq DESC LIMIT ?').all(taskId, limit)
      : this.db.prepare('SELECT * FROM audit_events ORDER BY seq DESC LIMIT ?').all(limit);
    return rows.map((r) => ({ ...r, details: parseJson(r.details) }));
  }

  verify() {
    let prev = GENESIS;
    let checked = 0;
    for (const row of this.db.prepare('SELECT * FROM audit_events ORDER BY seq').iterate()) {
      if (row.prev_hash !== prev || hashRow(prev, row) !== row.hash) {
        return { ok: false, checked, brokenAt: row.seq };
      }
      prev = row.hash;
      checked += 1;
    }
    return { ok: true, checked };
  }
}
