/**
 * Distributed workflow engine and task state machine (Section V).
 *
 *   QUEUED --plan--> PLANNED --dispatch--> AWAITING_APPROVAL --approve--> APPROVED
 *          --execute--> EXECUTING --commit--> COMPLETED
 *                                  --error---> FAILED
 *   AWAITING_APPROVAL --reject--> REJECTED;   QUEUED/PLANNED/AWAITING_APPROVAL/APPROVED --cancel--> CANCELLED
 *   PLANNED --(plan has no mutations)--> COMPLETED      QUEUED --(planning failed)--> FAILED
 *
 * Terminal states never change. Each change bumps `revision`; other nodes keep a mirror of the
 * task and accept a snapshot only when its revision is newer. The origin (planner) node owns the
 * task until it hands an approved plan to an executor, which then owns EXECUTING -> done.
 *
 * Approval tokens are HMAC-SHA256(MESH_SECRET, taskId:planHash). The executor recomputes the plan
 * hash from the steps it received, so an altered plan or a forged approval is refused.
 */
import { EventEmitter } from 'node:events';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { nowIso, parseJson } from '../db/database.js';
import { assertCan, can, RoleError } from './roles.js';
import { assessRisk } from '../agents/risk.js';
import { validateResolvedPlan } from '../agents/speculative.js';
import { ActivityType } from '../agents/activity.js';

export const TaskStatus = Object.freeze({
  QUEUED: 'QUEUED',
  PLANNED: 'PLANNED',
  AWAITING_APPROVAL: 'AWAITING_APPROVAL',
  APPROVED: 'APPROVED',
  EXECUTING: 'EXECUTING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
});

export const TERMINAL = new Set(['COMPLETED', 'FAILED', 'REJECTED', 'CANCELLED']);

const TRANSITIONS = {
  QUEUED: ['PLANNED', 'FAILED', 'CANCELLED'],
  PLANNED: ['AWAITING_APPROVAL', 'COMPLETED', 'CANCELLED'],
  AWAITING_APPROVAL: ['APPROVED', 'REJECTED', 'CANCELLED'],
  APPROVED: ['EXECUTING', 'CANCELLED'],
  EXECUTING: ['COMPLETED', 'FAILED'],
  COMPLETED: [],
  FAILED: [],
  REJECTED: [],
  CANCELLED: [],
};

export class WorkflowError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const planHash = (ops) => createHash('sha256').update(JSON.stringify(ops)).digest('hex');

export function approvalToken(secret, taskId, hash) {
  return createHmac('sha256', secret).update(`${taskId}:${hash}`).digest('hex');
}

function tokenMatches(secret, taskId, hash, token) {
  if (typeof token !== 'string' || token.length !== 64) return false;
  const expected = Buffer.from(approvalToken(secret, taskId, hash), 'hex');
  const given = Buffer.from(token, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export class TaskService extends EventEmitter {
  /**
   * @param {object} deps
   * @param {import('better-sqlite3').Database} deps.db
   * @param {string} deps.nodeId
   * @param {string} deps.role
   * @param {string} deps.secret          MESH_SECRET
   * @param {object} deps.replicator      Replicator
   * @param {object} deps.activity        ActivityLog
   * @param {object} deps.audit           AuditLog
   * @param {object} [deps.planner]       { plan(prompt, { taskId }) }
   * @param {Function} [deps.publish]     sends a mesh:control message
   * @param {Function} [deps.findExecutor] returns the node id of an online executor, or null
   * @param {object} [deps.options]       { autoApproveLowRisk, autoExecuteOnApprove }
   */
  constructor(deps) {
    super();
    Object.assign(this, {
      publish: () => {},
      findExecutor: () => null,
      deliberate: null, // async (task) => review outcome; set when agent dialogue is on
      checkAnswer: null, // async (task) => answer-check outcome, for questions; same condition
      options: {},
      logger: null,
      ...deps,
    });
    this.planning = new Set();
    this.pendingDispatch = new Set();
  }

  // ---------------------------------------------------------------- reads

  get(id) {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    if (!row) return null;
    const steps = this.db.prepare('SELECT * FROM task_steps WHERE task_id = ? ORDER BY idx').all(id);
    return toSnapshot(row, steps);
  }

  require(id) {
    const task = this.get(id);
    if (!task) throw new WorkflowError(404, 'NOT_FOUND', `Task ${id} not found`);
    return task;
  }

  list({ status = null, limit = 200 } = {}) {
    const statuses = status ? String(status).split(',').map((s) => s.trim().toUpperCase()) : null;
    const rows = statuses
      ? this.db
          .prepare(`SELECT * FROM tasks WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY created_at DESC LIMIT ?`)
          .all(...statuses, limit)
      : this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?').all(limit);
    const stepStmt = this.db.prepare('SELECT * FROM task_steps WHERE task_id = ? ORDER BY idx');
    return rows.map((row) => toSnapshot(row, stepStmt.all(row.id)));
  }

  counts() {
    const out = Object.fromEntries(Object.keys(TaskStatus).map((s) => [s, 0]));
    for (const r of this.db.prepare('SELECT status, COUNT(*) AS n FROM tasks GROUP BY status').all()) out[r.status] = r.n;
    return out;
  }

  // ---------------------------------------------------------------- lifecycle

  createTask({ prompt, actor = 'operator' }) {
    assertCan(this.role, 'plan');
    const text = String(prompt ?? '').trim();
    if (!text) throw new WorkflowError(400, 'INVALID', 'Describe what you want to do');
    if (text.length > 2000) throw new WorkflowError(400, 'INVALID', 'Keep the request under 2000 characters');

    const id = randomUUID();
    const ts = nowIso();
    this.db
      .prepare(`INSERT INTO tasks (id, origin_node, prompt, status, revision, created_at, updated_at)
        VALUES (?, ?, ?, 'QUEUED', 1, ?, ?)`)
      .run(id, this.nodeId, text, ts, ts);
    this.audit.append({ actor, action: 'TASK_CREATED', taskId: id, details: { prompt: text } });
    this.activity.record(ActivityType.TASK_SUBMITTED, `New request: "${truncate(text, 120)}"`, { taskId: id });
    const task = this.get(id);
    this.#changed(task);
    setImmediate(() => this.planTask(id).catch((error) => this.logger?.error('Planning crashed', error)));
    return task;
  }

  async planTask(id) {
    assertCan(this.role, 'plan');
    const task = this.require(id);
    if (task.status !== TaskStatus.QUEUED) {
      throw new WorkflowError(409, 'INVALID_STATE', `Only QUEUED tasks can be planned (task is ${task.status})`);
    }
    if (this.planning.has(id)) return task;
    this.planning.add(id);
    try {
      this.activity.record(ActivityType.PLANNING_STARTED, 'Planner is working out the steps', { taskId: id });
      let plan;
      try {
        plan = await this.planner.plan(task.prompt, { taskId: id });
      } catch (error) {
        const current = this.require(id);
        if (current.status !== TaskStatus.QUEUED) return current; // cancelled meanwhile
        this.#transition(id, TaskStatus.FAILED, { error: error.message, completed_at: nowIso() });
        this.audit.append({ actor: 'planner', action: 'PLANNING_FAILED', taskId: id, details: { error: error.message } });
        this.activity.record(ActivityType.TASK_FAILED, `Planning failed: ${error.message}`, {
          taskId: id,
          level: 'error',
          data: error.details ?? null,
        });
        return this.get(id);
      }

      if (this.require(id).status !== TaskStatus.QUEUED) return this.get(id);

      const ops = plan.steps.map((s) => s.op);
      const hash = planHash(ops);
      const risk = assessRisk(plan.steps);
      this.db.transaction(() => {
        const insert = this.db.prepare(`INSERT INTO task_steps (task_id, idx, operation, table_name, op, before, description, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'validated')`);
        plan.steps.forEach((step, idx) =>
          insert.run(id, idx, step.op.op, step.op.table, JSON.stringify(step.op), JSON.stringify(step.before ?? null), step.description),
        );
        this.#transition(id, TaskStatus.PLANNED, {
          plan_source: plan.source,
          plan_summary: plan.summary ?? null,
          plan_hash: hash,
          risk_level: risk.level,
          risk_reasons: JSON.stringify(risk.reasons),
          model_latency_ms: plan.latencyMs ?? null,
          planned_at: nowIso(),
        }, { emit: false });
      })();
      this.audit.append({
        actor: 'planner',
        action: 'TASK_PLANNED',
        taskId: id,
        details: { source: plan.source, steps: ops.length, planHash: hash, risk: risk.level },
      });
      this.#changed(this.get(id));

      if (ops.length === 0) {
        // A question: nothing to approve, execute or replicate. While the task is PLANNED, the
        // agent on another node answers the same question from its own replica.
        let check = null;
        if (this.checkAnswer) {
          try {
            check = await this.checkAnswer(this.get(id));
          } catch (error) {
            this.logger?.warn('Answer check failed:', error.message);
            check = { outcome: 'error', reason: error.message };
          }
          if (this.require(id).status !== TaskStatus.PLANNED) return this.get(id); // cancelled meanwhile
          check = { ...check, at: nowIso() };
        }
        this.#transition(id, TaskStatus.COMPLETED, {
          result: JSON.stringify({ readOnly: true, summary: plan.summary ?? 'Nothing to change.', ...(check ? { check } : {}) }),
          completed_at: nowIso(),
        });
        const checked =
          check?.outcome === 'agreed'
            ? `; ${check.checker_agent} on ${check.checker} got the same answer from its copy`
            : check?.outcome === 'disagreed'
              ? `; ${check.checker_agent} on ${check.checker} did not get the same answer from its copy`
              : '';
        this.activity.record(ActivityType.TASK_COMPLETED, `Answered without changing data, so nothing needs approval${checked}`, {
          taskId: id,
          level: check?.outcome === 'disagreed' ? 'warn' : 'info',
          data: check ? { check } : null,
        });
        return this.get(id);
      }
    } finally {
      this.planning.delete(id);
    }

    // Agent dialogue: the planner's agent discusses the plan with a reviewing agent on another
    // node (and may revise it) while the task stays PLANNED. A person still decides afterwards.
    let review = null;
    if (this.deliberate) {
      try {
        review = await this.deliberate(this.get(id));
      } catch (error) {
        this.logger?.warn('Agent review failed:', error.message);
        review = { outcome: 'error', reason: error.message };
      }
      if (this.require(id).status !== TaskStatus.PLANNED) return this.get(id); // cancelled meanwhile
    }
    return this.#requestApproval(id, review);
  }

  /** PLANNED -> AWAITING_APPROVAL, recording what the agents concluded. */
  #requestApproval(id, review = null) {
    const task = this.require(id);
    const fields = { requires_approval: 1 };
    if (review) fields.agent_review = JSON.stringify(review);
    this.#transition(id, TaskStatus.AWAITING_APPROVAL, fields);
    const n = task.steps.length;
    const verdict = review?.outcome === 'agreed' ? `; ${review.reviewer_agent ?? 'the reviewing agent'} agreed` : review?.outcome === 'disagreed' ? `; ${review.reviewer_agent ?? 'the reviewing agent'} still has concerns` : '';
    this.activity.record(
      ActivityType.APPROVAL_REQUESTED,
      `Plan with ${n} step${n === 1 ? '' : 's'} needs approval (risk: ${task.risk_level})${verdict}`,
      { taskId: id, data: { risk: { level: task.risk_level, reasons: task.risk_reasons }, review } },
    );
    // Never auto-approve a plan another agent objected to.
    if (this.options.autoApproveLowRisk && task.risk_level === 'low' && review?.outcome !== 'disagreed') {
      this.approve(id, { actor: 'policy:auto-approve-low-risk', note: 'Low risk; approved by policy' });
    }
    return this.get(id);
  }

  /**
   * Replaces a PLANNED task's plan after a reviewing agent's objection. Returns { ok, steps } or
   * { ok: false, error } (the caller's agent then explains instead of revising).
   */
  async revisePlan(id, feedback) {
    const task = this.require(id);
    if (task.status !== TaskStatus.PLANNED) return { ok: false, error: 'The task is no longer being planned' };
    let plan;
    try {
      plan = await this.planner.plan(task.prompt, { taskId: id, feedback: { text: feedback.text, previousSteps: task.steps.map((s) => s.description) } });
    } catch (error) {
      return { ok: false, error: error.message };
    }
    if (!plan.steps.length) return { ok: false, error: 'The revised plan would change nothing' };
    const ops = plan.steps.map((s) => s.op);
    const hash = planHash(ops);
    // Generated ids and timestamps differ on every run, so compare what the steps do.
    const same = (a, b) => a.length === b.length && a.every((d, i) => d === b[i]);
    if (hash === task.plan_hash || same(plan.steps.map((s) => s.description), task.steps.map((s) => s.description))) {
      return { ok: false, error: 'The planner arrived at the same plan again' };
    }
    if (this.require(id).status !== TaskStatus.PLANNED) return { ok: false, error: 'The task is no longer being planned' };
    const risk = assessRisk(plan.steps);
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM task_steps WHERE task_id = ?').run(id);
      const insert = this.db.prepare(`INSERT INTO task_steps (task_id, idx, operation, table_name, op, before, description, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'validated')`);
      plan.steps.forEach((step, idx) =>
        insert.run(id, idx, step.op.op, step.op.table, JSON.stringify(step.op), JSON.stringify(step.before ?? null), step.description),
      );
      this.#transition(
        id,
        TaskStatus.PLANNED,
        {
          plan_source: plan.source,
          plan_summary: plan.summary ?? null,
          plan_hash: hash,
          risk_level: risk.level,
          risk_reasons: JSON.stringify(risk.reasons),
          model_latency_ms: (task.model_latency_ms ?? 0) + (plan.latencyMs ?? 0),
        },
        { emit: false, sameState: true },
      );
    })();
    this.audit.append({ actor: 'planner', action: 'PLAN_REVISED', taskId: id, details: { reason: String(feedback.text).slice(0, 300), planHash: hash, steps: ops.length, risk: risk.level } });
    const updated = this.get(id);
    this.#changed(updated);
    return { ok: true, steps: updated.steps, risk };
  }

  /** At start-up: a task left PLANNED (its agent review was cut off) goes to approval. */
  resumePlanned() {
    const stuck = this.list({ status: TaskStatus.PLANNED }).filter((t) => t.origin_node === this.nodeId && t.steps.length);
    for (const task of stuck) this.#requestApproval(task.id, { outcome: 'interrupted', reason: 'The node restarted during the agents\' review' });
    return stuck.length;
  }

  approve(id, { actor = 'operator', note = null } = {}) {
    this.#guard('approve', id, actor);
    const task = this.#owned(id);
    if (task.status !== TaskStatus.AWAITING_APPROVAL) {
      throw new WorkflowError(409, 'INVALID_STATE', `Only tasks awaiting approval can be approved (task is ${task.status})`);
    }
    const updated = this.#transition(id, TaskStatus.APPROVED, { decided_by: actor, decision_note: note, decided_at: nowIso() });
    this.audit.append({ actor, action: 'TASK_APPROVED', taskId: id, details: { note, planHash: task.plan_hash } });
    this.activity.record(ActivityType.DECISION, `Approved by ${actor}${note ? `: ${note}` : ''}`, {
      taskId: id,
      data: { decision: 'approved' },
    });
    if (this.options.autoExecuteOnApprove !== false) this.dispatchExecution(id);
    return this.get(id) ?? updated;
  }

  reject(id, { actor = 'operator', note = null } = {}) {
    this.#guard('approve', id, actor);
    const task = this.#owned(id);
    if (task.status !== TaskStatus.AWAITING_APPROVAL) {
      throw new WorkflowError(409, 'INVALID_STATE', `Only tasks awaiting approval can be rejected (task is ${task.status})`);
    }
    this.#transition(id, TaskStatus.REJECTED, {
      decided_by: actor,
      decision_note: note,
      decided_at: nowIso(),
      completed_at: nowIso(),
    });
    this.audit.append({ actor, action: 'TASK_REJECTED', taskId: id, details: { note } });
    this.activity.record(ActivityType.DECISION, `Rejected by ${actor}${note ? `: ${note}` : ''}`, {
      taskId: id,
      data: { decision: 'rejected' },
    });
    return this.get(id);
  }

  cancel(id, { actor = 'operator' } = {}) {
    const task = this.#owned(id);
    if (task.status === TaskStatus.APPROVED && task.executor_node && task.executor_node !== this.nodeId) {
      throw new WorkflowError(409, 'INVALID_STATE', 'The task was already handed to an executor');
    }
    if (!TRANSITIONS[task.status].includes(TaskStatus.CANCELLED)) {
      throw new WorkflowError(409, 'INVALID_STATE', `A ${task.status} task cannot be cancelled`);
    }
    this.pendingDispatch.delete(id);
    this.#transition(id, TaskStatus.CANCELLED, { decided_by: actor, completed_at: nowIso() });
    this.audit.append({ actor, action: 'TASK_CANCELLED', taskId: id });
    this.activity.record(ActivityType.DECISION, `Cancelled by ${actor}`, { taskId: id, data: { decision: 'cancelled' } });
    return this.get(id);
  }

  /** Runs the approved plan here, or hands it to an executor over mesh:control. */
  dispatchExecution(id) {
    const task = this.#owned(id);
    if (task.status !== TaskStatus.APPROVED) {
      throw new WorkflowError(409, 'INVALID_STATE', `Only APPROVED tasks can be executed (task is ${task.status})`);
    }
    const token = approvalToken(this.secret, id, task.plan_hash);
    if (can(this.role, 'execute')) {
      this.pendingDispatch.delete(id);
      return this.executeTask(id, token);
    }
    const target = this.findExecutor();
    if (!target) {
      this.pendingDispatch.add(id);
      this.activity.record(ActivityType.EXECUTION_HANDOFF, 'Waiting for an executor node to come online', {
        taskId: id,
        level: 'warn',
      });
      return task;
    }
    this.pendingDispatch.delete(id);
    const updated = this.#transition(id, TaskStatus.APPROVED, { executor_node: target }, { sameState: true });
    this.publish({ type: 'EXECUTION_REQUEST', to: target, from: this.nodeId, task: updated, token });
    this.audit.append({ actor: 'planner', action: 'EXECUTION_REQUESTED', taskId: id, details: { executor: target } });
    this.activity.record(ActivityType.EXECUTION_HANDOFF, `Handed the approved plan to executor ${target}`, {
      taskId: id,
      data: { executor: target },
    });
    return updated;
  }

  /** Retries dispatch for approved tasks that were waiting for an executor. */
  /**
   * Called at start-up. A task can only be EXECUTING on this node if the process stopped between
   * marking it EXECUTING and its commit. The commit and the COMPLETED status are one transaction,
   * so nothing from the plan was written: fail it so it can be retried instead of hanging.
   */
  recoverInterrupted() {
    const stuck = this.list({ status: TaskStatus.EXECUTING }).filter((t) => t.executor_node === this.nodeId);
    for (const task of stuck) {
      const message = 'Execution was interrupted by a restart before it committed; no changes were written';
      this.db.prepare("UPDATE task_steps SET status = 'rolled_back' WHERE task_id = ?").run(task.id);
      this.#transition(task.id, TaskStatus.FAILED, { error: message, completed_at: nowIso() });
      this.audit.append({ actor: 'system', action: 'TASK_FAILED', taskId: task.id, details: { error: message } });
      this.activity.record(ActivityType.TASK_FAILED, message, { taskId: task.id, level: 'error' });
    }
    return stuck.length;
  }

  retryPendingDispatch() {
    for (const id of [...this.pendingDispatch]) {
      try {
        if (this.findExecutor()) this.dispatchExecution(id);
      } catch (error) {
        this.pendingDispatch.delete(id);
        this.logger?.warn('Dispatch retry failed', id, error.message);
      }
    }
  }

  /** Called on an executor when it receives EXECUTION_REQUEST. */
  handleExecutionRequest(message) {
    const snapshot = message.task;
    if (!snapshot?.id) return;
    try {
      assertCan(this.role, 'execute');
    } catch (error) {
      this.#blocked('execute', snapshot.id, message.from);
      return;
    }
    this.upsertSnapshot(snapshot);
    this.activity.record(ActivityType.AGENT_CHAT_MESSAGE, `Accepted the plan from ${message.from}; re-validating before commit`, {
      taskId: snapshot.id,
    });
    try {
      this.executeTask(snapshot.id, message.token);
    } catch (error) {
      this.activity.record(ActivityType.TASK_FAILED, `Refused execution: ${error.message}`, {
        taskId: snapshot.id,
        level: 'error',
      });
    }
  }

  executeTask(id, token) {
    this.#guard('execute', id, 'executor');
    const task = this.require(id);
    if (task.status !== TaskStatus.APPROVED) {
      throw new WorkflowError(409, 'INVALID_STATE', `Only APPROVED tasks can be executed (task is ${task.status})`);
    }
    const ops = task.steps.map((s) => s.op);
    if (planHash(ops) !== task.plan_hash || !tokenMatches(this.secret, id, task.plan_hash, token)) {
      this.audit.append({ actor: 'executor', action: 'APPROVAL_TOKEN_REJECTED', taskId: id });
      throw new WorkflowError(401, 'BAD_APPROVAL', 'The approval token does not match this plan');
    }

    this.#transition(id, TaskStatus.EXECUTING, { executor_node: this.nodeId, started_at: nowIso() });
    this.activity.record(ActivityType.EXECUTION_STARTED, `Executing ${ops.length} step${ops.length === 1 ? '' : 's'} in one transaction`, {
      taskId: id,
    });

    const setStep = this.db.prepare('UPDATE task_steps SET status = ?, tx_id = ?, error = ? WHERE task_id = ? AND idx = ?');
    let envelopes;
    try {
      envelopes = this.db.transaction(() => {
        // The plan was worked out on the planner's copy. If a row it changes is different here
        // now (a change the planner had not seen), its absolute values would overwrite that change.
        const current = validateResolvedPlan(this.db, ops, { befores: task.steps.map((s) => s.before ?? null) });
        const stale = current.errors.find((e) => e.code === 'STALE');
        if (stale) throw Object.assign(new Error(`Step ${stale.step + 1}: ${stale.message}`), { index: stale.step, errors: current.errors });
        const out = this.replicator.commitLocalInTransaction(ops, {
          taskId: id,
          onApplied: (envelope, idx) => setStep.run('applied', envelope.tx_id, null, id, idx),
        });
        this.#transition(id, TaskStatus.COMPLETED, {
          completed_at: nowIso(),
          result: JSON.stringify({ applied: out.length, txIds: out.map((e) => e.tx_id) }),
        }, { emit: false });
        return out;
      })();
    } catch (error) {
      const failedIdx = error.index ?? null;
      this.db.transaction(() => {
        task.steps.forEach((s) =>
          setStep.run(s.idx === failedIdx ? 'failed' : 'rolled_back', null, s.idx === failedIdx ? error.message : null, id, s.idx),
        );
        this.#transition(id, TaskStatus.FAILED, { error: error.message, completed_at: nowIso() }, { emit: false });
      })();
      this.audit.append({ actor: 'executor', action: 'TASK_FAILED', taskId: id, details: { error: error.message, step: failedIdx } });
      this.activity.record(ActivityType.TASK_FAILED, `Rolled back: ${error.message}`, {
        taskId: id,
        level: 'error',
        data: { step: failedIdx, errors: error.errors ?? null },
      });
      this.#changed(this.get(id));
      return this.get(id);
    }

    this.audit.append({ actor: 'executor', action: 'TASK_COMPLETED', taskId: id, details: { txIds: envelopes.map((e) => e.tx_id) } });
    this.activity.record(ActivityType.TASK_COMPLETED, `Committed ${envelopes.length} change${envelopes.length === 1 ? '' : 's'} and sent them to peers`, {
      taskId: id,
    });
    for (const envelope of envelopes) this.replicator.emit('committed', envelope);
    this.#changed(this.get(id));
    return this.get(id);
  }

  /** Accepts a task snapshot from another node when it is newer than the local copy. */
  upsertSnapshot(snapshot) {
    if (!snapshot?.id || !Number.isInteger(snapshot.revision)) return false;
    const local = this.db.prepare('SELECT revision, status FROM tasks WHERE id = ?').get(snapshot.id);
    if (local && local.revision >= snapshot.revision) return false;
    if (local && TERMINAL.has(local.status)) return false;
    this.db.transaction(() => {
      this.db
        .prepare(`INSERT INTO tasks (id, origin_node, prompt, status, revision, plan_source, plan_summary, plan_hash, risk_level,
            risk_reasons, requires_approval, decided_by, decision_note, executor_node, error, result, model_latency_ms,
            agent_review, created_at, updated_at, planned_at, decided_at, started_at, completed_at)
          VALUES (@id, @origin_node, @prompt, @status, @revision, @plan_source, @plan_summary, @plan_hash, @risk_level,
            @risk_reasons, @requires_approval, @decided_by, @decision_note, @executor_node, @error, @result, @model_latency_ms,
            @agent_review, @created_at, @updated_at, @planned_at, @decided_at, @started_at, @completed_at)
          ON CONFLICT(id) DO UPDATE SET status = excluded.status, revision = excluded.revision, plan_source = excluded.plan_source,
            plan_summary = excluded.plan_summary, plan_hash = excluded.plan_hash, risk_level = excluded.risk_level,
            risk_reasons = excluded.risk_reasons, requires_approval = excluded.requires_approval, decided_by = excluded.decided_by,
            decision_note = excluded.decision_note, executor_node = excluded.executor_node, error = excluded.error,
            result = excluded.result, model_latency_ms = excluded.model_latency_ms, agent_review = excluded.agent_review,
            updated_at = excluded.updated_at,
            planned_at = excluded.planned_at, decided_at = excluded.decided_at, started_at = excluded.started_at,
            completed_at = excluded.completed_at`)
        .run(fromSnapshot(snapshot));
      this.db.prepare('DELETE FROM task_steps WHERE task_id = ?').run(snapshot.id);
      const insert = this.db.prepare(`INSERT INTO task_steps (task_id, idx, operation, table_name, op, before, description, status, error, tx_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const s of snapshot.steps ?? []) {
        insert.run(snapshot.id, s.idx, s.op.op, s.op.table, JSON.stringify(s.op), JSON.stringify(s.before ?? null), s.description ?? '', s.status ?? 'pending', s.error ?? null, s.tx_id ?? null);
      }
    })();
    this.emit('task', this.get(snapshot.id), { local: false });
    return true;
  }

  // ---------------------------------------------------------------- internals

  #guard(action, taskId, actor) {
    if (can(this.role, action)) return;
    this.#blocked(action, taskId, actor);
    throw new RoleError(this.role, action);
  }

  #blocked(action, taskId, actor) {
    this.audit.append({ actor: actor ?? 'unknown', action: 'ROLE_VIOLATION', taskId, details: { role: this.role, attempted: action } });
    this.activity.record(ActivityType.GUARD_BLOCKED, `Blocked: a ${this.role} node may not ${action}`, {
      taskId,
      level: 'warn',
    });
  }

  #owned(id) {
    const task = this.require(id);
    if (task.origin_node !== this.nodeId) {
      throw new WorkflowError(409, 'NOT_OWNER', `Task belongs to node ${task.origin_node}; act on it there`);
    }
    return task;
  }

  #transition(id, to, fields = {}, { emit = true, sameState = false } = {}) {
    const current = this.db.prepare('SELECT status FROM tasks WHERE id = ?').get(id);
    if (!current) throw new WorkflowError(404, 'NOT_FOUND', `Task ${id} not found`);
    if (!(sameState && current.status === to) && !TRANSITIONS[current.status].includes(to)) {
      throw new WorkflowError(409, 'INVALID_STATE', `Cannot move a task from ${current.status} to ${to}`);
    }
    const columns = Object.keys(fields);
    const assignments = ['status = @status', 'revision = revision + 1', 'updated_at = @updated_at', ...columns.map((c) => `${c} = @${c}`)];
    this.db.prepare(`UPDATE tasks SET ${assignments.join(', ')} WHERE id = @id`).run({ ...fields, id, status: to, updated_at: nowIso() });
    const task = this.get(id);
    if (emit) this.#changed(task);
    return task;
  }

  #changed(task) {
    this.emit('task', task, { local: true });
  }
}

function toSnapshot(row, steps) {
  return {
    id: row.id,
    origin_node: row.origin_node,
    prompt: row.prompt,
    status: row.status,
    revision: row.revision,
    plan_source: row.plan_source,
    plan_summary: row.plan_summary,
    plan_hash: row.plan_hash,
    risk_level: row.risk_level,
    risk_reasons: parseJson(row.risk_reasons, []),
    requires_approval: Boolean(row.requires_approval),
    decided_by: row.decided_by,
    decision_note: row.decision_note,
    executor_node: row.executor_node,
    error: row.error,
    result: parseJson(row.result),
    model_latency_ms: row.model_latency_ms,
    agent_review: parseJson(row.agent_review),
    created_at: row.created_at,
    updated_at: row.updated_at,
    planned_at: row.planned_at,
    decided_at: row.decided_at,
    started_at: row.started_at,
    completed_at: row.completed_at,
    steps: steps.map((s) => ({
      idx: s.idx,
      operation: s.operation,
      table: s.table_name,
      op: parseJson(s.op),
      before: parseJson(s.before),
      description: s.description,
      status: s.status,
      error: s.error,
      tx_id: s.tx_id,
    })),
  };
}

function fromSnapshot(s) {
  return {
    id: s.id,
    origin_node: s.origin_node,
    prompt: s.prompt,
    status: s.status,
    revision: s.revision,
    plan_source: s.plan_source ?? null,
    plan_summary: s.plan_summary ?? null,
    plan_hash: s.plan_hash ?? null,
    risk_level: s.risk_level ?? null,
    risk_reasons: JSON.stringify(s.risk_reasons ?? []),
    requires_approval: s.requires_approval ? 1 : 0,
    decided_by: s.decided_by ?? null,
    decision_note: s.decision_note ?? null,
    executor_node: s.executor_node ?? null,
    error: s.error ?? null,
    result: s.result === null || s.result === undefined ? null : JSON.stringify(s.result),
    model_latency_ms: s.model_latency_ms ?? null,
    agent_review: s.agent_review ? JSON.stringify(s.agent_review) : null,
    created_at: s.created_at,
    updated_at: s.updated_at,
    planned_at: s.planned_at ?? null,
    decided_at: s.decided_at ?? null,
    started_at: s.started_at ?? null,
    completed_at: s.completed_at ?? null,
  };
}

const truncate = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
