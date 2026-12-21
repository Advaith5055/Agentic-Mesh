/**
 * Agent activity stream: what each agent did and why. Local events are stored and emitted
 * (the node broadcasts them over mesh:control); events from other nodes are stored once.
 *
 * Deliberation types from the paper: AGENT_CHAT_MESSAGE (rationale), AGENT_PROPOSAL (a
 * planner's candidate plan) and AGENT_VERIFICATION (a validator's schema/risk vote).
 */
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { nowIso, parseJson } from '../db/database.js';

export const ActivityType = Object.freeze({
  TASK_SUBMITTED: 'TASK_SUBMITTED',
  PLANNING_STARTED: 'PLANNING_STARTED',
  TEMPLATE_MATCH: 'TEMPLATE_MATCH',
  MODEL_CALL: 'MODEL_CALL',
  PLAN_REPAIR: 'PLAN_REPAIR',
  AGENT_PROPOSAL: 'AGENT_PROPOSAL',
  AGENT_VERIFICATION: 'AGENT_VERIFICATION',
  AGENT_CHAT_MESSAGE: 'AGENT_CHAT_MESSAGE',
  AGENT_DIALOGUE: 'AGENT_DIALOGUE', // agent-to-agent conversation over mesh:agents
  APPROVAL_REQUESTED: 'APPROVAL_REQUESTED',
  DECISION: 'DECISION',
  EXECUTION_HANDOFF: 'EXECUTION_HANDOFF',
  EXECUTION_STARTED: 'EXECUTION_STARTED',
  TASK_COMPLETED: 'TASK_COMPLETED',
  TASK_FAILED: 'TASK_FAILED',
  GUARD_BLOCKED: 'GUARD_BLOCKED',
  REPLICATION: 'REPLICATION',
  CONFLICT: 'CONFLICT',
  PEER: 'PEER',
  MODEL_STATUS: 'MODEL_STATUS',
});

export class ActivityLog extends EventEmitter {
  constructor({ db, nodeId, role }) {
    super();
    this.db = db;
    this.nodeId = nodeId;
    this.role = role;
    this.insert = db.prepare(`INSERT OR IGNORE INTO agent_events (id, ts, node_id, role, type, task_id, message, data, received_at)
      VALUES (@id, @ts, @node_id, @role, @type, @task_id, @message, @data, @received_at)`);
  }

  record(type, message, { taskId = null, data = null, level = 'info' } = {}) {
    const event = {
      id: randomUUID(),
      ts: nowIso(),
      node_id: this.nodeId,
      role: this.role,
      type,
      level,
      task_id: taskId,
      message,
      data,
    };
    this.#store(event);
    this.emit('event', event, { local: true });
    return event;
  }

  /** Stores an event received from another node. Returns false if already known. */
  ingest(event) {
    if (!event?.id || !event.type || typeof event.message !== 'string') return false;
    const stored = this.#store(event);
    if (stored) this.emit('event', event, { local: false });
    return stored;
  }

  #store(event) {
    const result = this.insert.run({
      id: event.id,
      ts: event.ts,
      node_id: event.node_id,
      role: event.role,
      type: event.type,
      task_id: event.task_id ?? null,
      message: event.message.slice(0, 2000),
      data: JSON.stringify({ ...(event.data ?? {}), level: event.level ?? 'info' }),
      received_at: nowIso(),
    });
    return result.changes > 0;
  }

  list({ taskId = null, limit = 200, before = null } = {}) {
    const clauses = [];
    const params = [];
    if (taskId) {
      clauses.push('task_id = ?');
      params.push(taskId);
    }
    if (before) {
      clauses.push('ts < ?');
      params.push(before);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(`SELECT * FROM agent_events ${where} ORDER BY ts DESC LIMIT ?`)
      .all(...params, Math.min(limit, 1000))
      .map(toEvent);
  }
}

function toEvent(row) {
  const data = parseJson(row.data, {});
  const { level = 'info', ...rest } = data ?? {};
  return {
    id: row.id,
    ts: row.ts,
    node_id: row.node_id,
    role: row.role,
    type: row.type,
    level,
    task_id: row.task_id,
    message: row.message,
    data: Object.keys(rest).length ? rest : null,
  };
}
