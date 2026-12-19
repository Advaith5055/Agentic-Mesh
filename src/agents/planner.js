/**
 * Planner agent. Turns a natural-language request into a validated list of concrete operations.
 *
 *   1. Template cache (regex) — milliseconds, no model.
 *   2. Local model via Ollama with a JSON schema, compact context and two examples.
 *   3. Speculative validation in a savepoint. If it fails, the errors go back to the model once
 *      (bounded repair). Never more than 1 + MAX_REPAIRS model calls per request.
 *
 * The planner reads its node's replica but never writes to it (everything is rolled back).
 */
import { matchTemplate } from './templates.js';
import { buildContext, buildPlannerMessages, buildRepairMessage, PLAN_SCHEMA } from './prompts.js';
import { speculativeValidate } from './speculative.js';
import { ActivityType } from './activity.js';
import { ModelError } from './ollama.js';

const MAX_REPAIRS = 1;

export class PlanError extends Error {
  constructor(message, details = null) {
    super(message);
    this.code = 'PLAN_FAILED';
    this.details = details;
  }
}

export class Planner {
  constructor({ db, client, activity, maxSteps = 12, logger }) {
    Object.assign(this, { db, client, activity, maxSteps, logger });
  }

  async plan(prompt, { taskId = null } = {}) {
    const started = performance.now();

    const template = matchTemplate(this.db, prompt);
    if (template) {
      const check = speculativeValidate(this.db, template.operations, { maxSteps: this.maxSteps });
      this.activity.record(ActivityType.TEMPLATE_MATCH, `Matched the "${template.template}" template; no model call needed`, {
        taskId,
        data: { template: template.template },
      });
      if (!check.ok) {
        this.#verification(taskId, check);
        throw new PlanError(check.errors.map((e) => e.message).join('; '), { errors: check.errors });
      }
      const result = {
        source: 'template',
        summary: template.summary,
        steps: check.steps,
        latencyMs: Math.round(performance.now() - started),
      };
      this.#proposal(taskId, result, check);
      return result;
    }

    const context = buildContext(this.db, prompt);
    const messages = buildPlannerMessages(context.text, prompt);
    let modelLatency = 0;
    let lastErrors = null;

    for (let round = 0; round <= MAX_REPAIRS; round++) {
      let reply;
      try {
        reply = await this.client.chatJson({ messages, schema: PLAN_SCHEMA, purpose: round === 0 ? 'plan' : 'plan-repair', taskId });
      } catch (error) {
        throw new PlanError(friendlyModelError(error), { code: error.code ?? 'MODEL_ERROR' });
      }
      modelLatency += reply.latencyMs;
      this.activity.record(
        ActivityType.MODEL_CALL,
        `${this.client.model} answered in ${(reply.latencyMs / 1000).toFixed(1)} s` +
          (reply.completionTokens ? ` (${reply.completionTokens} tokens)` : ''),
        {
          taskId,
          data: {
            model: this.client.model,
            latencyMs: reply.latencyMs,
            promptTokens: reply.promptTokens,
            completionTokens: reply.completionTokens,
            attempts: reply.attempts,
            context: context.counts,
            reply: reply.text.slice(0, 2000),
          },
        },
      );

      const raw = Array.isArray(reply.json.operations) ? reply.json.operations : Array.isArray(reply.json) ? reply.json : null;
      const summary = typeof reply.json.summary === 'string' ? reply.json.summary.slice(0, 500) : null;
      const withoutNoOps = raw ? dropNoOps(raw) : null;
      const deduped = withoutNoOps ? dropDuplicates(withoutNoOps) : null;
      const operations = deduped ? this.#keepInScope(deduped, prompt) : null;
      if (deduped && operations.length < deduped.length) {
        const n = deduped.length - operations.length;
        this.activity.record(
          ActivityType.AGENT_CHAT_MESSAGE,
          `Removed ${n} supplier step${n === 1 ? '' : 's'} the request did not ask for`,
          { taskId, level: 'warn' },
        );
      }
      if (raw && withoutNoOps.length < raw.length) {
        const n = raw.length - withoutNoOps.length;
        this.activity.record(ActivityType.AGENT_CHAT_MESSAGE, `Ignored ${n} update${n === 1 ? '' : 's'} from the model that changed nothing`, {
          taskId,
          level: 'warn',
        });
      }
      if (withoutNoOps && operations.length < withoutNoOps.length) {
        const n = withoutNoOps.length - operations.length;
        this.activity.record(ActivityType.AGENT_CHAT_MESSAGE, `Removed ${n} repeated operation${n === 1 ? '' : 's'} from the model's plan`, {
          taskId,
          level: 'warn',
        });
      }
      if (round > 0 && operations && operations.length === 0) {
        throw new PlanError('The model could not produce a valid plan for this request. Try rewording it.', { errors: lastErrors });
      }
      const check = operations
        ? speculativeValidate(this.db, operations, { maxSteps: this.maxSteps })
        : { ok: false, steps: [], errors: [{ step: 0, code: 'INVALID', message: 'Reply had no "operations" list' }], elapsedMs: 0 };

      this.#verification(taskId, check);
      if (check.ok) {
        const result = { source: 'model', summary, steps: check.steps, latencyMs: modelLatency, model: this.client.model };
        this.#proposal(taskId, result, check);
        return result;
      }

      lastErrors = check.errors;
      if (round < MAX_REPAIRS) {
        this.activity.record(ActivityType.PLAN_REPAIR, 'Plan failed validation; asking the model to correct it once', {
          taskId,
          level: 'warn',
          data: { errors: check.errors },
        });
        messages.push({ role: 'assistant', content: reply.text });
        messages.push({ role: 'user', content: buildRepairMessage(check.errors) });
      }
    }

    throw new PlanError(
      `The model's plan did not pass validation: ${lastErrors.map((e) => e.message).join('; ')}`,
      { errors: lastErrors },
    );
  }

  /**
   * Scope check: small models copy patterns from the examples, e.g. linking new items to a
   * supplier nobody mentioned. Supplier and link steps are kept only when the request talks about
   * suppliers/vendors/linking or names the supplier involved.
   */
  #keepInScope(operations, prompt) {
    const text = String(prompt).toLowerCase();
    if (/\b(suppl(y|ier|iers|ied)|vendors?|link(ed|s)?|sourced?|provides?)\b/.test(text)) return operations;
    return operations.filter((op) => {
      const table = String(op?.table ?? '').toLowerCase();
      if (!['suppliers', 'supplier', 'item_suppliers', 'item_supplier'].includes(table)) return true;
      const names = [op?.data?.supplier, op?.data?.name, op?.where?.name, op?.where?.supplier]
        .filter((v) => typeof v === 'string' && v.trim().length > 1)
        .map((v) => v.toLowerCase());
      return names.some((name) => text.includes(name));
    });
  }

  #proposal(taskId, result, check) {
    this.activity.record(
      ActivityType.AGENT_PROPOSAL,
      result.steps.length
        ? `Proposed ${result.steps.length} step${result.steps.length === 1 ? '' : 's'}: ${result.steps.map((s) => s.description).join('; ')}`
        : `No data changes needed. ${result.summary ?? ''}`.trim(),
      {
        taskId,
        data: { source: result.source, steps: result.steps.map((s) => ({ op: s.op, description: s.description })), validationMs: check.elapsedMs },
      },
    );
  }

  #verification(taskId, check) {
    this.activity.record(
      ActivityType.AGENT_VERIFICATION,
      check.ok
        ? `Schema check passed for ${check.steps.length} step${check.steps.length === 1 ? '' : 's'} (${check.elapsedMs} ms, rolled back)`
        : `Schema check failed: ${check.errors.map((e) => e.message).join('; ')}`,
      { taskId, level: check.ok ? 'info' : 'warn', data: { ok: check.ok, errors: check.errors, elapsedMs: check.elapsedMs } },
    );
  }
}

/** An UPDATE without a data object would change nothing; small models sometimes add one. */
function dropNoOps(operations) {
  return operations.filter((op) => {
    const kind = String(op?.op ?? op?.operation ?? '').toUpperCase();
    const data = op?.data ?? op?.values ?? op?.set;
    return !(kind === 'UPDATE' && (!data || typeof data !== 'object' || Object.keys(data).length === 0));
  });
}

/** Exact repeats (same op, table, where and data) would apply a change twice, e.g. +10% twice. */
function dropDuplicates(operations) {
  const seen = new Set();
  return operations.filter((op) => {
    const key = JSON.stringify(op);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function friendlyModelError(error) {
  if (error instanceof ModelError) return error.message;
  return `Model call failed: ${error.message}`;
}
