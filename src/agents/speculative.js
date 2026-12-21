/**
 * Speculative validation (Section V, "AI path"): a plan may reference rows it creates itself,
 * so each step is resolved, validated and tentatively applied inside SAVEPOINT speculative_val,
 * then everything is rolled back. One failing step fails the whole plan. Nothing is written.
 */
import { resolveIntent, ResolveError } from '../db/resolver.js';
import { validateOperation } from '../db/validator.js';
import { applyOperation } from '../db/sql.js';

const MAX_CONCRETE_STEPS = 200;

/**
 * @returns {{ ok: boolean, steps: Array<{op, before, description}>, errors: Array<{step:number, message:string, code:string}>, elapsedMs: number }}
 */
export function speculativeValidate(db, intents, { maxSteps = 12, maxRows = MAX_CONCRETE_STEPS } = {}) {
  const started = performance.now();
  const steps = [];
  const errors = [];

  if (!Array.isArray(intents)) {
    return { ok: false, steps, errors: [{ step: 0, code: 'INVALID', message: '"operations" must be a list' }], elapsedMs: 0 };
  }
  if (intents.length > maxSteps) {
    return {
      ok: false,
      steps,
      errors: [{ step: maxSteps, code: 'TOO_MANY_STEPS', message: `A plan may have at most ${maxSteps} operations (got ${intents.length})` }],
      elapsedMs: 0,
    };
  }

  db.exec('SAVEPOINT speculative_val');
  try {
    for (let i = 0; i < intents.length; i++) {
      let resolved;
      try {
        resolved = resolveIntent(db, intents[i]);
      } catch (error) {
        errors.push({ step: i, code: error instanceof ResolveError ? error.code : 'RESOLVE', message: error.message });
        break;
      }
      let failed = false;
      for (const r of resolved) {
        const check = validateOperation(db, r.op);
        if (!check.ok) {
          errors.push(...check.errors.map((e) => ({ step: i, code: e.code, field: e.field, message: e.message })));
          failed = true;
          break;
        }
        applyOperation(db, r.op);
        steps.push(r);
      }
      if (failed) break;
      if (steps.length > maxRows) {
        errors.push({ step: i, code: 'TOO_MANY_ROWS', message: `The plan would change more than ${maxRows} rows` });
        break;
      }
    }
  } finally {
    db.exec('ROLLBACK TO speculative_val');
    db.exec('RELEASE speculative_val');
  }

  return {
    ok: errors.length === 0,
    steps: errors.length ? [] : steps,
    errors,
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  };
}

/**
 * Validates an already-resolved plan (operations with keys and generated ids, as stored on a task)
 * against this database: each operation is validated and tentatively applied in a SAVEPOINT, then
 * rolled back. Used by an agent to check another node's plan on its own replica.
 */
export function validateResolvedPlan(db, ops, { maxSteps = MAX_CONCRETE_STEPS, befores = null } = {}) {
  const errors = [];
  if (!Array.isArray(ops)) return { ok: false, errors: [{ step: 0, code: 'INVALID', message: 'The plan must be a list of operations' }] };
  if (ops.length > maxSteps) return { ok: false, errors: [{ step: maxSteps, code: 'TOO_MANY_STEPS', message: `A plan may have at most ${maxSteps} operations` }] };
  db.exec('SAVEPOINT speculative_val');
  try {
    for (let i = 0; i < ops.length; i++) {
      const stale = befores ? staleRow(db, ops[i], befores[i]) : null;
      if (stale) {
        errors.push({ step: i, code: 'STALE', field: stale.column ?? null, message: stale.message });
        break;
      }
      const check = validateOperation(db, ops[i]);
      if (!check.ok) {
        errors.push(...check.errors.map((e) => ({ step: i, code: e.code, field: e.field, message: e.message })));
        break;
      }
      applyOperation(db, ops[i]);
    }
  } finally {
    db.exec('ROLLBACK TO speculative_val');
    db.exec('RELEASE speculative_val');
  }
  return { ok: errors.length === 0, errors };
}

const same = (a, b) => a === b || (a == null && b == null) || (a != null && b != null && typeof a !== 'object' && Number.isFinite(Number(a)) && Number(a) === Number(b) && String(a).trim() !== '' && String(b).trim() !== '');

/**
 * Optimistic concurrency: a planned UPDATE or DELETE records the values it expects to find
 * ("before"). If the row on this copy no longer has them, the plan was made from older data,
 * and applying its absolute values would overwrite the newer change (a lost update).
 * @returns {{ message: string, column?: string } | null}
 */
export function staleRow(db, op, before) {
  if (!before || typeof before !== 'object' || !op?.key || (op.op !== 'UPDATE' && op.op !== 'DELETE')) return null;
  const keys = Object.keys(op.key);
  const row = db.prepare(`SELECT * FROM ${op.table} WHERE ${keys.map((k) => `${k} = ?`).join(' AND ')}`).get(...keys.map((k) => op.key[k]));
  const label = row?.name ? `"${row.name}"` : `this ${op.table.replace(/_/g, ' ').replace(/s$/, '')} row`;
  if (!row) return { message: `The ${op.table.replace(/_/g, ' ').replace(/s$/, '')} this step changes no longer exists on this copy of the data` };
  for (const [column, expected] of Object.entries(before)) {
    if (!(column in row) || same(row[column], expected)) continue;
    return {
      column,
      message: `${label} changed after the plan was made: ${column} is ${row[column]} on this copy, the plan expected ${expected}. Plan the request again`,
    };
  }
  return null;
}

