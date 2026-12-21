/**
 * Reordering: which items are low once stock already on order is counted, and how much to order.
 *
 * The rule is deliberately simple and explainable, with no model involved:
 *   an item needs an order when   stock + on order <= reorder level
 *   the order brings it up to     max(2 x reorder level, reorder level + units sold in 14 days)
 *
 * Every node computes this from its own replica, so the planner's agent can draft the orders and
 * the reviewing agent can check each one against what it sees itself.
 */
export const REORDER_WINDOW_DAYS = 14;
export const REORDER_REQUEST = 'Reorder everything that is low on stock';

/** Units on open (ordered, not yet received or cancelled) purchase orders, by item id. */
export function onOrder(db) {
  return new Map(
    db
      .prepare("SELECT item_id, SUM(quantity) AS units, COUNT(*) AS orders FROM purchase_orders WHERE status = 'ordered' GROUP BY item_id")
      .all()
      .map((r) => [r.item_id, { units: r.units, orders: r.orders }]),
  );
}

/** What one item needs, or null when it needs no order. `item` has id, stock and reorder_level. */
export function reorderNeed(item, { onOrderUnits = 0, sold = 0 } = {}) {
  if (item.stock + onOrderUnits > item.reorder_level) return null;
  const target = Math.max(item.reorder_level * 2, item.reorder_level + sold);
  const quantity = target - item.stock - onOrderUnits;
  return quantity > 0 ? { target, quantity } : null;
}

/**
 * Items that need an order, most urgent first (least stock relative to the reorder level).
 * @returns {Array<{ item_id, name, sku, stock, reorder_level, on_order, sold, supplier, quantity, target, why }>}
 */
export function reorderSuggestions(db, { now = new Date(), days = REORDER_WINDOW_DAYS } = {}) {
  const open = onOrder(db);
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const sold = new Map(
    db
      .prepare("SELECT item_id, -SUM(change) AS units FROM stock_movements WHERE reason = 'sale' AND occurred_at > ? AND occurred_at <= ? GROUP BY item_id")
      .all(since, now.toISOString())
      .map((r) => [r.item_id, r.units]),
  );
  const supplierOf = db.prepare(
    'SELECT s.name FROM item_suppliers l JOIN suppliers s ON s.id = l.supplier_id WHERE l.item_id = ? ORDER BY s.name, s.id LIMIT 1',
  );
  const suggestions = [];
  for (const item of db.prepare('SELECT id, name, sku, stock, reorder_level FROM items WHERE stock <= reorder_level ORDER BY name, id').all()) {
    const onOrderUnits = open.get(item.id)?.units ?? 0;
    const soldUnits = sold.get(item.id) ?? 0;
    const need = reorderNeed(item, { onOrderUnits, sold: soldUnits });
    if (!need) continue;
    suggestions.push({
      item_id: item.id,
      name: item.name,
      sku: item.sku,
      stock: item.stock,
      reorder_level: item.reorder_level,
      on_order: onOrderUnits,
      sold: soldUnits,
      supplier: supplierOf.get(item.id)?.name ?? null,
      quantity: need.quantity,
      target: need.target,
      why:
        `${item.stock} in stock against a reorder level of ${item.reorder_level}` +
        (onOrderUnits ? `, ${onOrderUnits} already on order` : '') +
        `; ${soldUnits} sold in the last ${days} days, so order up to ${need.target}`,
    });
  }
  const headroom = (s) => (s.stock + s.on_order) / Math.max(s.reorder_level, 1);
  return suggestions.sort((a, b) => headroom(a) - headroom(b) || a.name.localeCompare(b.name));
}

/** Open and recently closed purchase orders with the names a person needs to read them. */
export function listOrders(db, { status = null, limit = 200 } = {}) {
  return db
    .prepare(
      `SELECT o.*, i.name AS item_name, i.sku AS item_sku, i.stock AS item_stock, s.name AS supplier_name
       FROM purchase_orders o JOIN items i ON i.id = o.item_id LEFT JOIN suppliers s ON s.id = o.supplier_id
       ${status ? 'WHERE o.status = @status' : ''}
       ORDER BY (o.status = 'ordered') DESC, COALESCE(o.closed_at, o.ordered_at) DESC, o.id LIMIT @limit`,
    )
    .all({ status, limit });
}
