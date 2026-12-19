/**
 * Deterministic risk assessment of a resolved plan. Decides how prominently the approval view
 * flags a plan and whether AUTO_APPROVE_LOW_RISK may skip the human gate. No model involved.
 */
export function assessRisk(steps) {
  const reasons = [];
  let level = 0; // 0 low, 1 medium, 2 high
  const raise = (to, reason) => {
    level = Math.max(level, to);
    reasons.push(reason);
  };

  const deletes = steps.filter((s) => s.op.op === 'DELETE');
  const updates = steps.filter((s) => s.op.op === 'UPDATE');

  if (deletes.length) raise(2, `Deletes ${deletes.length} row${deletes.length === 1 ? '' : 's'}`);

  if (updates.length > 5) raise(2, `Changes ${updates.length} existing rows at once`);
  else if (updates.length > 1) raise(1, `Changes ${updates.length} existing rows`);

  for (const step of updates) {
    const oldPrice = step.before?.price;
    const newPrice = step.op.data?.price;
    if (typeof oldPrice === 'number' && typeof newPrice === 'number' && oldPrice > 0) {
      const change = Math.abs(newPrice - oldPrice) / oldPrice;
      if (change > 0.5) {
        raise(2, `Price of one item changes by ${Math.round(change * 100)}%`);
        break;
      } else if (change > 0) {
        raise(1, 'Changes item prices');
      }
    }
  }

  for (const step of updates) {
    if (step.op.data?.stock === 0) {
      raise(1, 'Sets stock to zero');
      break;
    }
  }

  if (steps.length > 8) raise(1, `Plan has ${steps.length} steps`);
  if (steps.length && !reasons.length) reasons.push('Only adds new rows');

  return { level: ['low', 'medium', 'high'][level], reasons: [...new Set(reasons)] };
}
