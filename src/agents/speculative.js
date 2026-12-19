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
export function speculativeValidate(db, intents, { maxSteps = 12 } = {}) {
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
      if (steps.length > MAX_CONCRETE_STEPS) {
        errors.push({ step: i, code: 'TOO_MANY_ROWS', message: `The plan would change more than ${MAX_CONCRETE_STEPS} rows` });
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
