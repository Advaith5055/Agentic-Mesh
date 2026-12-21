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
  const allUpdates = steps.filter((s) => s.op.op === 'UPDATE');
  // A sale, delivery, waste or return comes with the items.stock update it implies: count the pair
  // once, as the movement. A correction is the ledger note of a stock edit: count the edit.
  const allMovements = steps.filter((s) => s.op.op === 'INSERT' && s.op.table === 'stock_movements');
  const movements = allMovements.filter((s) => s.op.data?.reason !== 'correction');
  const moved = new Set(movements.map((s) => s.op.data?.item_id));
  const paired = (s) => s.op.table === 'items' && moved.has(s.op.key?.id) && Object.keys(s.op.data ?? {}).every((c) => c === 'stock');
  const updates = allUpdates.filter((s) => !paired(s));

  const orders = steps.filter((s) => s.op.op === 'INSERT' && s.op.table === 'purchase_orders');
  const ordered = orders.reduce((n, s) => n + (s.op.data?.quantity ?? 0), 0);
  if (ordered >= 1000) raise(1, `Orders ${ordered} units in one plan`);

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

  for (const step of allUpdates) {
    if (step.op.data?.stock === 0) {
      raise(1, 'Sets stock to zero');
      break;
    }
  }

  const out = movements.filter((s) => s.op.data?.change < 0).reduce((n, s) => n - s.op.data.change, 0);
  if (out >= 100) raise(1, `Takes ${out} units out of stock`);

  const auxiliary = allUpdates.length - updates.length + (allMovements.length - movements.length);
  const counted = steps.length - auxiliary;
  if (counted > 8) raise(1, `Plan has ${counted} steps`);
  if (steps.length && !reasons.length) {
    if (updates.length) reasons.push('Changes one existing row; nothing is deleted');
    else if (movements.length && movements.length === counted) {
      reasons.push(`Records ${movements.length} stock movement${movements.length === 1 ? '' : 's'}; nothing is deleted`);
    } else if (orders.length && orders.length === counted) {
      reasons.push(`Places ${orders.length} purchase order${orders.length === 1 ? '' : 's'}; stock does not change until they arrive`);
    } else reasons.push('Only adds new rows');
  }

  return { level: ['low', 'medium', 'high'][level], reasons: [...new Set(reasons)] };
}
