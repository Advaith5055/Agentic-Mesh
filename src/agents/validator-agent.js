/**
 * Validator agent (validator role, and peers). Two jobs, neither of which writes data:
 *
 *  1. reviewProposal: when a planner broadcasts AGENT_PROPOSAL, re-check the proposed concrete
 *     operations against this node's own replica (savepoint + rollback) and vote with an
 *     AGENT_VERIFICATION event that includes a deterministic risk assessment.
 *  2. auditSchema: on request (or on a timer), ask the local model to review the schema and
 *     recent conflicts for normalisation or indexing issues. Advisory only; never blocks writes.
 */
import { validateOperation } from '../db/validator.js';
import { applyOperation } from '../db/sql.js';
import { APP_DDL } from '../db/schema.js';
import { assessRisk } from './risk.js';
import { staleRow } from './speculative.js';
import { planHash } from '../mesh/workflow.js';
import { ActivityType } from './activity.js';

const AUDIT_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: { severity: { type: 'string', enum: ['info', 'warning'] }, message: { type: 'string' } },
        required: ['severity', 'message'],
      },
    },
  },
  required: ['findings'],
};

export class ValidatorAgent {
  constructor({ db, nodeId, activity, client = null, logger }) {
    Object.assign(this, { db, nodeId, activity, client, logger });
  }

  reviewProposal(event) {
    const steps = event?.data?.steps;
    if (!Array.isArray(steps) || steps.length === 0) return null;
    const started = performance.now();
    const problems = [];
    this.db.exec('SAVEPOINT validator_review');
    try {
      steps.forEach((step, i) => {
        if (problems.length) return;
        const stale = staleRow(this.db, step.op, step.before);
        if (stale) return problems.push(`step ${i + 1}: ${stale.message}`);
        const check = validateOperation(this.db, step.op);
        if (!check.ok) problems.push(`step ${i + 1}: ${check.errors.map((e) => e.message).join('; ')}`);
        else applyOperation(this.db, step.op);
      });
    } finally {
      this.db.exec('ROLLBACK TO validator_review');
      this.db.exec('RELEASE validator_review');
    }
    const risk = assessRisk(steps.map((s) => ({ op: s.op, before: null })));
    const elapsedMs = Math.round((performance.now() - started) * 100) / 100;
    const vote = problems.length ? 'concern' : 'pass';
    return this.activity.record(
      ActivityType.AGENT_VERIFICATION,
      vote === 'pass'
        ? `Independent check on ${this.nodeId}: all ${steps.length} step${steps.length === 1 ? '' : 's'} valid on this replica; risk ${risk.level} (${risk.reasons.join(', ')})`
        : `Independent check on ${this.nodeId} found a problem: ${problems[0]}`,
      { taskId: event.task_id, level: vote === 'pass' ? 'info' : 'warn', data: { vote, risk, elapsedMs, reviewer: this.nodeId, plan_hash: planHash(steps.map((s) => s.op)) } },
    );
  }

  async auditSchema() {
    if (!this.client) throw new Error('This node has no model configured');
    const counts = Object.fromEntries(
      ['categories', 'items', 'suppliers', 'item_suppliers'].map((t) => [t, this.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]),
    );
    const conflicts = this.db
      .prepare('SELECT table_name, reason FROM mesh_conflicts ORDER BY detected_at DESC LIMIT 5')
      .all()
      .map((c) => `${c.table_name}: ${c.reason}`);
    const reply = await this.client.chatJson({
      purpose: 'schema-audit',
      schema: AUDIT_SCHEMA,
      messages: [
        {
          role: 'system',
          content:
            'You review a SQLite schema for normalisation (3NF) problems and missing indexes. Reply with JSON {"findings":[{"severity":"info"|"warning","message":"..."}]}. At most 4 short findings. If the schema is fine, say so in one info finding.',
        },
        {
          role: 'user',
          content: `Schema:\n${APP_DDL.trim()}\n\nRow counts: ${JSON.stringify(counts)}\nRecent replication conflicts: ${conflicts.join(' | ') || 'none'}`,
        },
      ],
    });
    const findings = (reply.json.findings ?? []).slice(0, 4).filter((f) => typeof f?.message === 'string');
    for (const f of findings) {
      this.activity.record(ActivityType.AGENT_CHAT_MESSAGE, `Schema review: ${f.message.slice(0, 300)}`, {
        level: f.severity === 'warning' ? 'warn' : 'info',
        data: { kind: 'schema-audit' },
      });
    }
    return { findings, latencyMs: reply.latencyMs };
  }
}
