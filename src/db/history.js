/**
 * Read-only history queries for the data explorer.
 *
 *  - rowHistory(): every version of one row, rebuilt from the replication ledger (mesh_log):
 *    which node made each change, when, the old and new values, and the vector clock it carried.
 *    Entries are folded in this node's apply order, which respects causal order.
 *  - inventoryAt(): stock of every item at a point in time, from the stock movement ledger
 *    (business time: when a sale or delivery happened, not when it was replicated).
 *  - movementDays(): units sold, delivered, wasted and returned per local calendar day.
 */
import { TABLES } from './schema.js';
import { onOrder } from './reorder.js';
import { getRow } from './sql.js';
import { parseJson } from './database.js';

export class HistoryError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const ROW_ID = "COALESCE(json_extract(row_data, '$.key.id'), json_extract(row_data, '$.data.id'))";

export function labelFor(db, table, row) {
  if (!row) return null;
  if (table === 'items') return `${row.name} (${row.sku})`;
  if (table === 'stock_movements') {
    const item = db.prepare('SELECT name, sku FROM items WHERE id = ?').get(row.item_id);
    return `${row.reason} of ${Math.abs(row.change)} ${item ? `for ${item.name}` : ''}`.trim();
  }
  if (table === 'purchase_orders') {
    const item = db.prepare('SELECT name FROM items WHERE id = ?').get(row.item_id);
    return `order of ${row.quantity} ${item ? item.name : ''}`.trim();
  }
  return row.name ?? null;
}

/**
 * @param {object} names node_id -> { name, role } for the nodes this node knows about
 */
export function rowHistory(db, table, id, { names = {} } = {}) {
  const spec = TABLES[table];
  if (!spec) throw new HistoryError(404, 'UNKNOWN_TABLE', `No table ${table}`);
  if (spec.primaryKey.length !== 1 || spec.primaryKey[0] !== 'id') {
    throw new HistoryError(400, 'NO_ROW_ID', `Rows of ${table} have no single id; open the item or supplier instead`);
  }
  const entries = db
    .prepare(`SELECT * FROM mesh_log WHERE table_name = ? AND ${ROW_ID} = ? ORDER BY seq`)
    .all(table, String(id));
  const conflict = db.prepare('SELECT reason FROM mesh_conflicts WHERE tx_id = ?');
  // A stock update is committed next to the movement that caused it (same origin, adjacent sequence).
  const neighbours = db.prepare("SELECT row_data FROM mesh_log WHERE table_name = 'stock_movements' AND peer_id = ? AND origin_seq IN (?, ?)");
  const causeOf = (entry) => {
    for (const row of neighbours.all(entry.peer_id, entry.origin_seq - 1, entry.origin_seq + 1)) {
      const m = parseJson(row.row_data, {})?.data;
      if (m?.item_id === String(id)) return { reason: m.reason, change: m.change, note: m.note ?? null, occurred_at: m.occurred_at };
    }
    return null;
  };
  const task = db.prepare('SELECT id, prompt FROM tasks WHERE id = ?');

  let state = null;
  let version = 0;
  const versions = entries.map((entry) => {
    const { key, data } = parseJson(entry.row_data, {});
    const applied = entry.status === 'applied';
    let next = state;
    let changes = [];
    if (entry.operation === 'INSERT') {
      next = { ...data };
      changes = Object.entries(data ?? {}).filter(([c]) => c !== 'id').map(([column, to]) => ({ column, from: null, to }));
    } else if (entry.operation === 'UPDATE') {
      changes = Object.entries(data ?? {}).map(([column, to]) => ({ column, from: state?.[column] ?? null, to }));
      next = { ...(state ?? key), ...data };
    } else if (entry.operation === 'DELETE' || entry.operation === 'REMOVE') {
      next = null;
    } else if (entry.operation === 'PUT') {
      // A repair from conflict resolution: the whole row as it should be on every node.
      next = { ...data };
      changes = Object.entries(data ?? {})
        .filter(([column, to]) => column !== 'id' && (state?.[column] ?? null) !== to)
        .map(([column, to]) => ({ column, from: state?.[column] ?? null, to }));
    }
    if (applied) {
      state = next;
      version += 1;
    }
    const origin = names[entry.peer_id] ?? {};
    const linked = entry.task_id ? task.get(entry.task_id) : null;
    return {
      seq: entry.seq,
      version: applied ? version : null,
      tx_id: entry.tx_id,
      operation: entry.operation,
      status: entry.status,
      reason: applied ? null : entry.status === 'superseded' ? 'A later resolution of this row had already been applied' : conflict.get(entry.tx_id)?.reason ?? 'Refused by validation on this node',
      origin: entry.peer_id,
      origin_name: origin.name ?? null,
      origin_role: origin.role ?? null,
      origin_seq: entry.origin_seq,
      origin_ts: entry.origin_ts,
      applied_at: entry.applied_at,
      clock: parseJson(entry.vector_clock, {}),
      task: linked ? { id: linked.id, prompt: linked.prompt } : null,
      movement: table === 'items' && entry.operation === 'UPDATE' && data && 'stock' in data ? causeOf(entry) : null,
      changes,
      state: state ? { ...state } : null,
    };
  });

  const current = getRow(db, table, { id }) ?? null;
  const result = {
    table,
    id,
    label: labelFor(db, table, current ?? state ?? versions.at(-1)?.state),
    current,
    versions,
    // A row can disappear without a ledger entry of its own: deleting an item removes its
    // movements and supplier links through ON DELETE CASCADE on every replica.
    removed_with_parent: !current && state !== null,
  };
  if (table === 'items') {
    result.movements = db
      .prepare('SELECT id, change, reason, stock_after, note, occurred_at, created_at FROM stock_movements WHERE item_id = ? ORDER BY occurred_at, rowid')
      .all(id);
  }
  return result;
}

/**
 * Stock of every item at `at` (ISO time), or now when `at` is empty. For a past time the stock is
 * the stock after the last movement up to then; an item whose first movement comes later had the
 * stock just before that movement. Items created after `at` are left out, and so are items
 * deleted since (the explorer reads the current tables).
 */
export function inventoryAt(db, at = null) {
  const when = at ? new Date(at) : null;
  if (when && Number.isNaN(when.getTime())) throw new HistoryError(400, 'BAD_TIME', '"at" must be an ISO date and time');
  const iso = when?.toISOString() ?? null;
  const rows = db
    .prepare(
      `WITH before AS (
         SELECT item_id, stock_after FROM (
           SELECT item_id, stock_after, ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY occurred_at DESC, rowid DESC) AS rn
           FROM stock_movements WHERE @at IS NOT NULL AND occurred_at <= @at) WHERE rn = 1),
       after AS (
         SELECT item_id, stock_after - change AS stock_before FROM (
           SELECT item_id, stock_after, change, ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY occurred_at ASC, rowid ASC) AS rn
           FROM stock_movements WHERE @at IS NOT NULL AND occurred_at > @at) WHERE rn = 1),
       moved AS (SELECT item_id, MAX(stock_after) AS peak FROM stock_movements GROUP BY item_id)
       SELECT i.id, i.name, i.sku, i.price, i.reorder_level, i.created_at, i.stock AS stock_now,
              c.id AS category_id, c.name AS category,
              b.stock_after AS stock_before_at, a.stock_before AS stock_after_at, (m.item_id IS NOT NULL) AS has_movements, m.peak
       FROM items i JOIN categories c ON c.id = i.category_id
       LEFT JOIN before b ON b.item_id = i.id LEFT JOIN after a ON a.item_id = i.id LEFT JOIN moved m ON m.item_id = i.id
       ORDER BY c.name, i.name`,
    )
    .all({ at: iso });

  // Units sold in the 7 days up to the chosen time: what the item moves at.
  const end = when ?? new Date();
  const sold = new Map(
    db
      .prepare(`SELECT item_id, -SUM(change) AS units FROM stock_movements
                WHERE reason = 'sale' AND occurred_at > ? AND occurred_at <= ? GROUP BY item_id`)
      .all(new Date(end.getTime() - 7 * 86_400_000).toISOString(), end.toISOString())
      .map((r) => [r.item_id, r.units]),
  );

  // Units on purchase orders that were open at the chosen time.
  const ordered = iso
    ? new Map(
        db
          .prepare('SELECT item_id, SUM(quantity) AS units FROM purchase_orders WHERE ordered_at <= @at AND (closed_at IS NULL OR closed_at > @at) GROUP BY item_id')
          .all({ at: iso })
          .map((r) => [r.item_id, r.units]),
      )
    : new Map([...onOrder(db)].map(([id, o]) => [id, o.units]));

  const items = [];
  for (const r of rows) {
    let stock = r.stock_now;
    let known = true;
    if (iso) {
      if (r.stock_before_at !== null) stock = r.stock_before_at;
      else if (r.created_at > iso) continue; // did not exist yet
      else if (r.stock_after_at !== null) stock = r.stock_after_at;
      else known = false; // no movements recorded: today's stock is the best estimate
    }
    items.push({
      id: r.id,
      name: r.name,
      sku: r.sku,
      price: r.price,
      reorder_level: r.reorder_level,
      category_id: r.category_id,
      category: r.category,
      stock,
      stock_now: r.stock_now,
      // The highest stock the ledger has seen: a scale for the stock bar.
      peak: Math.max(r.peak ?? 0, r.stock_now, stock, r.reorder_level * 2, 1),
      low: stock <= r.reorder_level,
      value: Math.round(stock * r.price * 100) / 100,
      sold_7d: sold.get(r.id) ?? 0,
      on_order: ordered.get(r.id) ?? 0,
      known,
    });
  }

  const categories = db
    .prepare('SELECT id, name FROM categories ORDER BY name')
    .all()
    .map((c) => {
      const own = items.filter((i) => i.category_id === c.id);
      return {
        id: c.id,
        name: c.name,
        items: own.length,
        units: own.reduce((n, i) => n + i.stock, 0),
        value: Math.round(own.reduce((n, i) => n + i.value, 0) * 100) / 100,
        low: own.filter((i) => i.low).length,
      };
    })
    .filter((c) => c.items > 0 || !iso);

  const range = db.prepare('SELECT MIN(occurred_at) AS first, MAX(occurred_at) AS last, COUNT(*) AS n FROM stock_movements').get();
  return {
    at: iso,
    items,
    categories,
    totals: {
      items: items.length,
      units: items.reduce((n, i) => n + i.stock, 0),
      value: Math.round(items.reduce((n, i) => n + i.value, 0) * 100) / 100,
      low: items.filter((i) => i.low).length,
      out: items.filter((i) => i.stock === 0).length,
    },
    movements: { first: range.first, last: range.last, count: range.n },
  };
}

/**
 * Units per local calendar day for the last `days` days (today included), by reason.
 * tzOffset is JavaScript's getTimezoneOffset(): minutes to add to local time to get UTC.
 */
export function movementDays(db, { days = 8, tzOffset = 0, now = new Date(), categoryId = null } = {}) {
  const shift = -Math.max(-840, Math.min(840, Math.round(Number(tzOffset) || 0)));
  const local = (iso) => new Date(new Date(iso).getTime() + shift * 60_000).toISOString().slice(0, 10);
  const today = local(now.toISOString());
  const list = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - i);
    list.push(d.toISOString().slice(0, 10));
  }
  const start = new Date(new Date(`${list[0]}T00:00:00Z`).getTime() - shift * 60_000).toISOString();
  const rows = db
    .prepare(
      `SELECT date(m.occurred_at, @shift) AS day, m.reason, SUM(ABS(m.change)) AS units, COUNT(*) AS n
       FROM stock_movements m JOIN items i ON i.id = m.item_id
       WHERE m.occurred_at >= @start AND (@category IS NULL OR i.category_id = @category) GROUP BY day, m.reason`,
    )
    .all({ shift: `${shift >= 0 ? '+' : ''}${shift} minutes`, start, category: categoryId });
  return list.map((day) => {
    const entry = { day, sale: 0, delivery: 0, waste: 0, return: 0, correction: 0 };
    for (const r of rows) if (r.day === day) entry[r.reason] = r.units;
    return entry;
  });
}
