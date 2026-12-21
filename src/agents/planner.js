/**
 * Planner agent. Turns a natural-language request into a validated list of concrete operations.
 *
 *   1. Template cache (regex) — milliseconds, no model. Common questions are answered the same
 *      way, from the replica (questions.js).
 *   2. Local model via Ollama with a JSON schema, compact context and two examples.
 *   3. Speculative validation in a savepoint. If it fails, the errors go back to the model once
 *      (bounded repair). Never more than 1 + MAX_REPAIRS model calls per request.
 *
 * The planner reads its node's replica but never writes to it (everything is rolled back).
 */
import { matchTemplate } from './templates.js';
import { answerQuestion, isQuestionOnly } from './questions.js';
import { buildContext, buildPlannerMessages, buildRepairMessage, PLAN_SCHEMA } from './prompts.js';
import { speculativeValidate } from './speculative.js';
import { ActivityType } from './activity.js';
import { ModelError } from './ollama.js';
import { itemMention, mentionsMovement, reasonsIn } from './movement-words.js';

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

  /**
   * skipTemplates is for the manual model check (scripts/check-ollama.mjs).
   * feedback ({ text, previousSteps }) re-plans after a reviewing agent's objection; it always
   * goes to the model, because a template would only reproduce the plan that was objected to.
   */
  async plan(prompt, { taskId = null, skipTemplates = false, feedback = null } = {}) {
    const started = performance.now();

    const template = skipTemplates || feedback ? null : matchTemplate(this.db, prompt) ?? answerQuestion(this.db, prompt);
    if (template) {
      const check = speculativeValidate(this.db, template.operations, { maxSteps: this.maxSteps });
      const answered = template.template.startsWith('answer-');
      this.activity.record(ActivityType.TEMPLATE_MATCH, answered ? 'Answered from this node\'s data; no model call needed' : `Matched the "${template.template}" template; no model call needed`, {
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

    // A request that only asks something never changes data, whatever the model proposes.
    const questionOnly = isQuestionOnly(prompt);
    const context = buildContext(this.db, prompt);
    const messages = buildPlannerMessages(context.text, prompt, feedback);
    let modelLatency = 0;
    let lastErrors = null;
    let previous = null; // { operations, failedStep } from the round that failed validation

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
      let operations;
      if (questionOnly && raw && raw.length) {
        this.activity.record(
          ActivityType.AGENT_CHAT_MESSAGE,
          `The request only asks a question, so the ${raw.length === 1 ? 'change' : `${raw.length} changes`} the model proposed ${raw.length === 1 ? 'was' : 'were'} dropped; nothing will be written`,
          { taskId, level: 'warn' },
        );
        operations = [];
      } else {
        operations = raw ? this.#clean(raw, prompt, taskId) : null;
      }
      if (round > 0 && operations && operations.length === 0) {
        throw new PlanError('The model could not produce a valid plan for this request. Try rewording it.', { errors: lastErrors });
      }
      if (round > 0 && operations && previous && operations.length < previous.operations.length) {
        operations = mergeRepair(previous, operations);
        this.activity.record(
          ActivityType.AGENT_CHAT_MESSAGE,
          `The correction only returned the fixed step; kept the ${previous.operations.length - 1} other step(s) from the first plan around it`,
          { taskId, level: 'warn' },
        );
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
      previous = operations ? { operations, failedStep: check.errors[0]?.step ?? 0 } : null;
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
   * Deterministic clean-up of the model's operations before validation. Every change is logged
   * to the activity feed so the person approving the plan can see what was adjusted and why.
   */
  #clean(raw, prompt, taskId) {
    const note = (message) => this.activity.record(ActivityType.AGENT_CHAT_MESSAGE, message, { taskId, level: 'warn' });
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

    const withoutNoOps = dropNoOps(raw);
    if (withoutNoOps.length < raw.length) note(`Ignored ${plural(raw.length - withoutNoOps.length, 'update')} from the model that changed nothing`);

    const deduped = dropDuplicates(withoutNoOps);
    if (deduped.length < withoutNoOps.length) note(`Removed ${plural(withoutNoOps.length - deduped.length, 'repeated operation')} from the model's plan`);

    const inScope = this.#keepInScope(deduped, prompt);
    if (inScope.length < deduped.length) note(`Removed ${plural(deduped.length - inScope.length, 'supplier step')} the request did not ask for`);

    const movementsInScope = keepMovementsInScope(inScope, prompt);
    if (movementsInScope.length < inScope.length) note(`Removed ${plural(inScope.length - movementsInScope.length, 'stock movement')} the request did not ask for`);

    const { operations: movementsFixed, notes: movementNotes } = this.#fixMovements(movementsInScope, prompt);
    for (const message of movementNotes) note(message);

    const { operations: withCategory, attached } = attachNewCategory(movementsFixed);
    if (attached.length) note(`Put ${plural(attached.length, 'new item')} in the category this plan adds (“${attached[0].category}”); the model left the category out`);

    const { operations, swapped } = this.#fixItemReferences(withCategory);
    for (const s of swapped) note(`Step looked up item ${s.from} “${s.value}”, which only exists as ${s.to === 'sku' ? 'a SKU' : 'an item name'}; matched it by ${s.to}`);
    return operations;
  }

  /**
   * Two mistakes the small model makes with stock movements, fixed only when the request leaves no
   * doubt (and logged for the approver):
   *  - the wrong reason, e.g. a "delivery" when the request only talks about sales;
   *  - the wrong item, when the item it picked is not mentioned at all and exactly one item the
   *    request does name is not used by any other step.
   */
  #fixMovements(operations, prompt) {
    const notes = [];
    if (!operations.some(isMovement)) return { operations, notes };
    const events = reasonsIn(prompt).filter((r) => EVENT_REASONS.includes(r));
    const items = this.db.prepare('SELECT name, sku FROM items').all();
    const bySku = new Map(items.map((i) => [i.sku.toLowerCase(), i]));
    const byName = new Map(items.map((i) => [i.name.toLowerCase(), i]));
    const skuOf = (op) => {
      const d = op?.data ?? {};
      const w = op?.where ?? {};
      const ref = d.item_sku ?? d.sku ?? w.sku ?? w.item_sku ?? null;
      if (ref) return String(ref).toLowerCase();
      const name = d.item ?? d.item_name ?? (isMovement(op) ? d.name : null) ?? w.name;
      return name ? byName.get(String(name).toLowerCase())?.sku.toLowerCase() ?? null : null;
    };
    const used = new Set(operations.map(skuOf).filter(Boolean));
    const named = items.filter((i) => ['sku', 'full'].includes(itemMention(prompt, i)));

    const result = operations.map((op) => {
      if (!isMovement(op) || !op.data || typeof op.data !== 'object') return op;
      const data = { ...op.data };
      const raw = String(data.reason ?? '').toLowerCase();
      const reason = REASON_OF[raw] ?? raw;
      if (events.length === 1 && reason !== events[0] && reason !== 'correction') {
        notes.push(`The request only describes ${events[0] === 'waste' ? 'waste' : `${events[0]}s`}; recorded a step the model marked as ${reason ? `"${reason}"` : 'having no reason'} as a ${events[0]}`);
        data.reason = events[0];
      }
      const sku = skuOf(op);
      const item = sku ? bySku.get(sku) : null;
      if (item && !itemMention(prompt, item)) {
        const free = named.filter((i) => !used.has(i.sku.toLowerCase()));
        if (free.length === 1) {
          notes.push(`The model recorded a movement for ${item.name} (${item.sku}), which the request does not mention; used ${free[0].name} (${free[0].sku}), which it does`);
          for (const k of ['item_sku', 'sku', 'item', 'item_name', 'name', 'item_id']) delete data[k];
          data.item_sku = free[0].sku;
          used.add(free[0].sku.toLowerCase());
        }
      }
      return { ...op, data };
    });
    return { operations: result, notes };
  }

  /**
   * Small models sometimes put a SKU in "name" (or a name in "sku") when matching an item.
   * Only fixed when the value matches nothing in its own field and exactly one item in the other,
   * so the result cannot point at a different row than the request meant.
   */
  #fixItemReferences(operations) {
    const swapped = [];
    const byName = this.db.prepare('SELECT COUNT(*) AS n FROM items WHERE name = ? COLLATE NOCASE');
    const bySku = this.db.prepare('SELECT COUNT(*) AS n FROM items WHERE sku = ? COLLATE NOCASE');
    const result = operations.map((op) => {
      const where = op?.where;
      if (!isTable(op, 'items', 'item') || !where || typeof where !== 'object') return op;
      const keys = Object.keys(where);
      if (keys.length !== 1 || typeof where[keys[0]] !== 'string') return op;
      const [from] = keys;
      const value = where[from];
      const to = from === 'name' ? 'sku' : from === 'sku' ? 'name' : null;
      if (!to) return op;
      const own = (from === 'name' ? byName : bySku).get(value).n;
      const other = (to === 'name' ? byName : bySku).get(value).n;
      if (own !== 0 || other !== 1) return op;
      swapped.push({ from, to, value });
      return { ...op, where: { [to]: value } };
    });
    return { operations: result, swapped };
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
        data: { source: result.source, steps: result.steps.map((s) => ({ op: s.op, before: s.before ?? null, description: s.description })), validationMs: check.elapsedMs },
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

/**
 * A stock movement says something happened (a sale, a delivery, waste). Small models sometimes
 * add one next to a new item's opening stock, which would count the stock twice. Movements are
 * kept only when the request talks about such an event.
 */
function keepMovementsInScope(operations, prompt) {
  if (mentionsMovement(prompt)) return operations;
  return operations.filter((op) => !isMovement(op));
}

const isMovement = (op) => isInsert(op) && isTable(op, 'stock_movements', 'stock_movement', 'movement', 'movements');
const EVENT_REASONS = ['sale', 'delivery', 'waste', 'return'];
const REASON_OF = { sold: 'sale', sales: 'sale', received: 'delivery', delivered: 'delivery', wasted: 'waste', spoiled: 'waste', returned: 'return' };

/** An UPDATE without a data object would change nothing; small models sometimes add one. */
function dropNoOps(operations) {
  return operations.filter((op) => {
    const kind = String(op?.op ?? op?.operation ?? '').toUpperCase();
    const data = op?.data ?? op?.values ?? op?.set;
    return !(kind === 'UPDATE' && (!data || typeof data !== 'object' || Object.keys(data).length === 0));
  });
}

const isTable = (op, ...names) => names.includes(String(op?.table ?? '').toLowerCase());
const isInsert = (op) => String(op?.op ?? op?.operation ?? '').toUpperCase() === 'INSERT';

/**
 * Small models often add a category and an item in one plan but forget to say which category the
 * item belongs to. When the plan adds exactly one category, a new item with no category can only
 * reasonably mean that one. Anything less clear-cut is left for validation and the repair round.
 */
function attachNewCategory(operations) {
  const added = operations.filter((op) => isInsert(op) && isTable(op, 'categories', 'category') && typeof op.data?.name === 'string');
  if (added.length !== 1) return { operations, attached: [] };
  const category = added[0].data.name;
  const attached = [];
  const result = operations.map((op) => {
    if (!isInsert(op) || !isTable(op, 'items', 'item') || !op.data || typeof op.data !== 'object') return op;
    const d = op.data;
    if (d.category !== undefined || d.category_name !== undefined || d.category_id !== undefined) return op;
    attached.push({ item: d.name, category });
    return { ...op, data: { ...d, category } };
  });
  return { operations: result, attached };
}

/**
 * Validation stops at the first failing step, so every step before it passed. When the model's
 * correction is shorter than the plan it corrects, it usually re-sent only the fixed step and
 * dropped the rest; put the fix in place of the failing step and keep the other steps around it.
 */
function mergeRepair(previous, fixes) {
  const { operations, failedStep } = previous;
  return dropDuplicates([...operations.slice(0, failedStep), ...fixes, ...operations.slice(failedStep + 1)]);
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
