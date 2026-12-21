/**
 * Resolves *intent* operations (what a planner or a person writes) into *concrete* operations
 * (exact keys and literal values) that can be validated, approved, replicated and replayed
 * identically on every node.
 *
 * Intent form, as produced by the planner model or sent to the fast path:
 *   { op: 'INSERT', table: 'items', data: { name, sku, price, stock, category: 'Beverages' } }
 *   { op: 'UPDATE', table: 'items', where: { sku: 'TEA-01' }, data: { price: { $mul: 1.1 } } }
 *   { op: 'DELETE', table: 'categories', where: { name: 'Snacks' } }
 *
 *   { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: -3, reason: 'sale' } }
 *
 * Names are accepted in place of ids (category -> category_id, item_sku / supplier -> link ids).
 * The resolver reads the database it is given, so inside a savepoint it sees rows created by
 * earlier steps of the same plan.
 *
 *   { op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'TEA-01', quantity: 24, supplier: 'Acme Foods' } }
 *   { op: 'UPDATE', table: 'purchase_orders', where: { item_sku: 'TEA-01', status: 'ordered' }, data: { status: 'received' } }
 *
 * Stock is kept in step with the movement ledger: a movement resolves to the movement row plus
 * the matching items.stock update, and a direct stock edit gets a 'correction' movement.
 * Receiving a purchase order resolves to the order's update plus a delivery movement.
 */
import { randomUUID } from 'node:crypto';
import { TABLES, MOVEMENT_REASONS, ORDER_STATUSES } from './schema.js';
import { quoteIdent } from './sql.js';
import { MOVEMENT_SIGN } from './validator.js';

const MAX_MATCHED_ROWS = 500;

export class ResolveError extends Error {
  constructor(message, code = 'RESOLVE') {
    super(message);
    this.code = code;
  }
}

const TABLE_ALIASES = {
  category: 'categories', categories: 'categories',
  item: 'items', items: 'items', product: 'items', products: 'items',
  supplier: 'suppliers', suppliers: 'suppliers', vendor: 'suppliers', vendors: 'suppliers',
  item_supplier: 'item_suppliers', item_suppliers: 'item_suppliers',
  stock_movement: 'stock_movements', stock_movements: 'stock_movements', movement: 'stock_movements', movements: 'stock_movements',
  purchase_order: 'purchase_orders', purchase_orders: 'purchase_orders', order: 'purchase_orders', orders: 'purchase_orders', reorder: 'purchase_orders', reorders: 'purchase_orders',
};

const STATUS_ALIASES = {
  open: 'ordered', placed: 'ordered', pending: 'ordered',
  arrived: 'received', delivered: 'received', receive: 'received', complete: 'received', completed: 'received',
  canceled: 'cancelled', cancel: 'cancelled',
};
const orderStatus = (value) => {
  const key = String(value).trim().toLowerCase();
  const status = STATUS_ALIASES[key] ?? key;
  if (!ORDER_STATUSES.includes(status)) throw new ResolveError(`Unknown order status "${value}"; use one of ${ORDER_STATUSES.join(', ')}`, 'ENUM');
  return status;
};

const REASON_ALIASES = {
  sold: 'sale', sales: 'sale', sell: 'sale',
  received: 'delivery', receive: 'delivery', delivered: 'delivery', deliveries: 'delivery', restock: 'delivery', restocked: 'delivery', purchase: 'delivery',
  adjustment: 'correction', adjust: 'correction', count: 'correction', recount: 'correction', stocktake: 'correction',
  wasted: 'waste', spoiled: 'waste', expired: 'waste', damaged: 'waste', spoilage: 'waste',
  returned: 'return', refund: 'return', returns: 'return',
};

export function normalizeIntent(raw) {
  if (!raw || typeof raw !== 'object') throw new ResolveError('Each operation must be an object', 'INVALID');
  const op = String(raw.op ?? raw.operation ?? raw.action ?? '').toUpperCase();
  if (!['INSERT', 'UPDATE', 'DELETE'].includes(op)) {
    throw new ResolveError(`Operation must be INSERT, UPDATE or DELETE (got "${raw.op ?? raw.operation ?? ''}")`, 'OPERATION_NOT_ALLOWED');
  }
  const tableKey = String(raw.table ?? raw.table_name ?? '').trim().toLowerCase().replace(/\s+/g, '_');
  const table = TABLE_ALIASES[tableKey];
  if (!table) throw new ResolveError(`Table "${raw.table ?? ''}" is not allowed`, 'UNKNOWN_TABLE');
  const data = raw.data ?? raw.values ?? raw.set ?? {};
  const where = raw.where ?? raw.match ?? raw.filter ?? null;
  if (typeof data !== 'object' || Array.isArray(data)) throw new ResolveError('data must be an object', 'INVALID');
  return { op, table, data: { ...data }, where: where && typeof where === 'object' ? { ...where } : null };
}

/**
 * @returns {Array<{ op: object, before: object|null, description: string }>}
 */
export function resolveIntent(db, raw, { now = () => new Date().toISOString(), uuid = randomUUID } = {}) {
  const intent = normalizeIntent(raw);
  const spec = TABLES[intent.table];
  if (!spec.operations.includes(intent.op)) {
    throw new ResolveError(`${intent.op} is not allowed on ${intent.table}`, 'OPERATION_NOT_ALLOWED');
  }

  if (intent.op === 'INSERT' && intent.table === 'stock_movements') return resolveMovement(db, intent.data, { now, uuid });
  if (intent.op === 'INSERT' && intent.table === 'purchase_orders') return resolveOrder(db, intent.data, { now, uuid });

  if (intent.op === 'INSERT') {
    const data = resolveReferenceNames(db, intent.table, intent.data);
    coerceTypes(spec, data);
    if (spec.columns.id && !data.id) data.id = uuid();
    if (spec.columns.created_at && !data.created_at) data.created_at = now();
    for (const [column, col] of Object.entries(spec.columns)) {
      if (data[column] === undefined && col.default !== undefined) data[column] = col.default;
    }
    const op = { op: 'INSERT', table: intent.table, data };
    const steps = [{ op, before: null, description: describe(db, op, null) }];
    // Opening stock goes into the movement ledger too, so an item's movements always add up to its stock.
    if (intent.table === 'items' && Number.isInteger(data.stock) && data.stock > 0 && typeof data.id === 'string') {
      const movement = {
        op: 'INSERT',
        table: 'stock_movements',
        data: { id: uuid(), item_id: data.id, change: data.stock, reason: 'correction', stock_after: data.stock, note: 'Opening stock', occurred_at: data.created_at, created_at: data.created_at },
      };
      steps.push({ op: movement, before: null, description: `Record opening stock of ${data.stock} for "${data.name}" (${data.sku})`, paired: true });
    }
    return steps;
  }

  if (!intent.where || Object.keys(intent.where).length === 0) {
    throw new ResolveError(`${intent.op} on ${intent.table} needs a "where" object`, 'KEY');
  }
  const rows = findRows(db, intent.table, intent.where);
  if (rows.length === 0) {
    throw new ResolveError(`No ${intent.table} row matches ${JSON.stringify(intent.where)}`, 'NOT_FOUND');
  }

  if (intent.table === 'purchase_orders') return resolveOrderUpdate(db, rows, intent.data, { now, uuid });

  return rows.flatMap((row) => {
    const key = Object.fromEntries(spec.primaryKey.map((c) => [c, row[c]]));
    if (intent.op === 'DELETE') {
      const op = { op: 'DELETE', table: intent.table, key };
      return [{ op, before: row, description: describe(db, op, row) }];
    }
    const changes = computeUpdate(db, spec, intent.table, intent.data, row);
    const before = Object.fromEntries(Object.keys(changes).map((c) => [c, row[c]]));
    const op = { op: 'UPDATE', table: intent.table, key, data: changes };
    const steps = [{ op, before, description: describe(db, op, row) }];
    // A direct stock edit is recorded in the movement ledger as a correction.
    const delta = intent.table === 'items' && Number.isInteger(changes.stock) && changes.stock >= 0 ? changes.stock - row.stock : 0;
    if (delta !== 0) {
      const movement = {
        op: 'INSERT',
        table: 'stock_movements',
        data: { id: uuid(), item_id: row.id, change: delta, reason: 'correction', stock_after: changes.stock, note: 'Stock edited directly', occurred_at: now(), created_at: now() },
      };
      steps.push({ op: movement, before: null, description: describe(db, movement, null), paired: true });
    }
    return steps;
  });
}

/**
 * A stock movement: the ledger row plus the items.stock update it implies, computed from the
 * stock as it is now (inside a plan, after the plan's earlier steps).
 */
function resolveMovement(db, input, { now, uuid }) {
  const data = { ...input };
  const take = (...names) => {
    let found;
    for (const name of names) {
      const value = data[name];
      if (found === undefined && value !== undefined && value !== null && value !== '') found = value;
      delete data[name];
    }
    return found;
  };
  let itemId = take('item_id');
  const sku = take('item_sku', 'sku');
  const itemName = take('item', 'item_name', 'name');
  if (!itemId && sku !== undefined) itemId = lookupId(db, 'items', 'sku', sku, 'item');
  else if (!itemId && itemName !== undefined) itemId = lookupItem(db, itemName);
  if (!itemId) throw new ResolveError('A stock movement needs the item: give "item_sku"', 'REQUIRED');
  const item = db.prepare('SELECT id, name, sku, stock FROM items WHERE id = ?').get(itemId);
  if (!item) throw new ResolveError('The item for this stock movement does not exist', 'FOREIGN_KEY');

  const rawReason = take('reason', 'type', 'kind');
  const reasonKey = rawReason === undefined ? undefined : String(rawReason).trim().toLowerCase();
  const reason = reasonKey === undefined ? undefined : (REASON_ALIASES[reasonKey] ?? reasonKey);
  if (reason !== undefined && !MOVEMENT_REASONS.includes(reason)) {
    throw new ResolveError(`Unknown movement reason "${rawReason}"; use one of ${MOVEMENT_REASONS.join(', ')}`, 'ENUM');
  }

  let change = take('change', 'quantity', 'qty', 'units', 'amount');
  if (typeof change === 'string') change = Number(change.replace(/[,\s]/g, ''));
  if (typeof change !== 'number' || !Number.isFinite(change)) {
    throw new ResolveError('A stock movement needs "change": a whole number of units', 'TYPE');
  }
  const finalReason = reason ?? (change > 0 ? 'delivery' : 'correction');
  // People and models write "sold 3" as +3; the reason decides the direction.
  const sign = MOVEMENT_SIGN[finalReason];
  if (sign) change = sign * Math.abs(change);

  const stockAfter = item.stock + change;
  if (Number.isInteger(change) && stockAfter < 0) {
    throw new ResolveError(
      `Not enough stock: "${item.name}" (${item.sku}) has ${item.stock}, and this ${finalReason} takes out ${Math.abs(change)}`,
      'RANGE',
    );
  }
  const note = take('note', 'comment', 'description');
  const occurredAt = take('occurred_at', 'at', 'date');
  const movement = {
    op: 'INSERT',
    table: 'stock_movements',
    data: {
      ...data, // anything left over is an unknown column; the validator reports it
      id: uuid(),
      item_id: item.id,
      change,
      reason: finalReason,
      stock_after: stockAfter,
      ...(note !== undefined ? { note: String(note).trim() } : {}),
      occurred_at: occurredAt !== undefined ? String(occurredAt) : now(),
      created_at: now(),
    },
  };
  const update = { op: 'UPDATE', table: 'items', key: { id: item.id }, data: { stock: stockAfter } };
  return [
    { op: movement, before: null, description: describe(db, movement, null) },
    { op: update, before: { stock: item.stock }, description: describe(db, update, item), paired: true },
  ];
}

/** Reads and removes the first given value among several spellings of one field. */
const taker = (data) => (...names) => {
  let found;
  for (const name of names) {
    const value = data[name];
    if (found === undefined && value !== undefined && value !== null && value !== '') found = value;
    delete data[name];
  }
  return found;
};

const wholeNumber = (value) => (typeof value === 'string' && value.trim() !== '' ? Number(value.replace(/[,\s]/g, '')) : value);

/** A new purchase order: the item, how many, and the supplier (the item's own supplier unless one is named). */
function resolveOrder(db, input, { now, uuid }) {
  const data = { ...input };
  const take = taker(data);
  let itemId = take('item_id');
  const sku = take('item_sku', 'sku');
  const itemName = take('item', 'item_name', 'name');
  if (!itemId && sku !== undefined) itemId = lookupId(db, 'items', 'sku', sku, 'item');
  else if (!itemId && itemName !== undefined) itemId = lookupItem(db, itemName);
  if (!itemId) throw new ResolveError('A purchase order needs the item: give "item_sku"', 'REQUIRED');
  const item = db.prepare('SELECT id, name, sku FROM items WHERE id = ?').get(itemId);
  if (!item) throw new ResolveError('The item for this purchase order does not exist', 'FOREIGN_KEY');

  let supplierId = take('supplier_id');
  const supplierName = take('supplier', 'supplier_name', 'from');
  if (!supplierId && supplierName !== undefined) supplierId = lookupId(db, 'suppliers', 'name', supplierName, 'supplier');
  // No supplier named: use the item's own. With several, the first by name, so every node picks the same one.
  supplierId ??= db
    .prepare('SELECT s.id FROM item_suppliers l JOIN suppliers s ON s.id = l.supplier_id WHERE l.item_id = ? ORDER BY s.name, s.id LIMIT 1')
    .get(item.id)?.id;

  const quantity = wholeNumber(take('quantity', 'qty', 'units', 'change', 'amount'));
  if (typeof quantity !== 'number' || !Number.isFinite(quantity)) {
    throw new ResolveError('A purchase order needs "quantity": a whole number of units', 'TYPE');
  }
  const status = take('status');
  if (status !== undefined && orderStatus(status) !== 'ordered') {
    throw new ResolveError('A new purchase order starts as "ordered". Mark it received with an UPDATE once it arrives', 'STATE');
  }
  const note = take('note', 'comment', 'description');
  const orderedAt = take('ordered_at', 'at', 'date');
  const op = {
    op: 'INSERT',
    table: 'purchase_orders',
    data: {
      ...data, // anything left over is an unknown column; the validator reports it
      id: uuid(),
      item_id: item.id,
      ...(supplierId ? { supplier_id: supplierId } : {}),
      quantity,
      status: 'ordered',
      ...(note !== undefined ? { note: String(note).trim() } : {}),
      ordered_at: orderedAt !== undefined ? String(orderedAt) : now(),
      created_at: now(),
    },
  };
  return [{ op, before: null, description: describe(db, op, null) }];
}

/**
 * Changes to open purchase orders. Receiving one adds the delivery movement and the stock update
 * it implies; several orders for one item received together stack on each other's stock.
 */
function resolveOrderUpdate(db, rows, input, { now, uuid }) {
  const data = { ...input };
  const take = taker(data);
  const rawStatus = take('status');
  const status = rawStatus === undefined ? undefined : orderStatus(rawStatus);
  const quantity = wholeNumber(take('quantity', 'qty', 'units'));
  const supplierName = take('supplier', 'supplier_name');
  const supplierId = take('supplier_id') ?? (supplierName !== undefined ? lookupId(db, 'suppliers', 'name', supplierName, 'supplier') : undefined);
  const note = take('note', 'comment');
  const closedAt = take('closed_at', 'received_at', 'at', 'date');
  const arrived = new Map(); // item id -> units received by earlier orders in this same change

  return rows.flatMap((row) => {
    const item = db.prepare('SELECT id, name, sku, stock FROM items WHERE id = ?').get(row.item_id);
    if (row.status !== 'ordered') {
      throw new ResolveError(`The order of ${row.quantity} ${item ? `"${item.name}" (${item.sku})` : 'units'} was already ${row.status}`, 'STATE');
    }
    const changes = { ...data }; // unknown columns are left for the validator to report
    if (quantity !== undefined && quantity !== row.quantity) changes.quantity = quantity;
    if (supplierId !== undefined && supplierId !== row.supplier_id) changes.supplier_id = supplierId;
    if (note !== undefined) changes.note = String(note).trim();
    if (status !== undefined && status !== 'ordered') {
      changes.status = status;
      changes.closed_at = closedAt !== undefined ? String(closedAt) : now();
    }
    if (Object.keys(changes).length === 0) throw new ResolveError('This change leaves the purchase order as it is', 'INVALID');
    const op = { op: 'UPDATE', table: 'purchase_orders', key: { id: row.id }, data: changes };
    const before = Object.fromEntries(Object.keys(changes).map((c) => [c, row[c] ?? null]));
    const steps = [{ op, before, description: describe(db, op, row) }];
    if (changes.status !== 'received') return steps;
    if (!item) throw new ResolveError('The item for this purchase order does not exist', 'FOREIGN_KEY');

    const units = changes.quantity ?? row.quantity;
    const stockBefore = item.stock + (arrived.get(item.id) ?? 0);
    arrived.set(item.id, (arrived.get(item.id) ?? 0) + units);
    const from = changes.supplier_id ?? row.supplier_id;
    const supplier = from ? db.prepare('SELECT name FROM suppliers WHERE id = ?').get(from)?.name : null;
    const movement = {
      op: 'INSERT',
      table: 'stock_movements',
      data: {
        id: uuid(),
        item_id: item.id,
        change: units,
        reason: 'delivery',
        stock_after: stockBefore + units,
        note: supplier ? `Purchase order from ${supplier}` : 'Purchase order',
        occurred_at: changes.closed_at,
        created_at: now(),
      },
    };
    const update = { op: 'UPDATE', table: 'items', key: { id: item.id }, data: { stock: stockBefore + units } };
    steps.push(
      { op: movement, before: null, description: describe(db, movement, null), paired: true },
      { op: update, before: { stock: stockBefore }, description: describe(db, update, { ...item, stock: stockBefore }), paired: true },
    );
    return steps;
  });
}

function resolveReferenceNames(db, table, input) {
  const data = { ...input };
  const take = (...names) => {
    for (const name of names) {
      if (data[name] !== undefined && data[name] !== null && data[name] !== '') {
        const value = data[name];
        for (const n of names) delete data[n];
        return value;
      }
    }
    for (const n of names) delete data[n];
    return undefined;
  };

  if (table === 'items' && !data.category_id) {
    const category = take('category', 'category_name');
    if (category !== undefined) data.category_id = lookupId(db, 'categories', 'name', category, 'category');
  } else if (table === 'items') {
    take('category', 'category_name');
  }

  if (table === 'item_suppliers') {
    if (!data.item_id) {
      const sku = take('item_sku', 'sku');
      const itemName = take('item', 'item_name');
      if (sku !== undefined) data.item_id = lookupId(db, 'items', 'sku', sku, 'item');
      else if (itemName !== undefined) data.item_id = lookupItem(db, itemName);
    }
    if (!data.supplier_id) {
      const supplier = take('supplier', 'supplier_name');
      if (supplier !== undefined) data.supplier_id = lookupId(db, 'suppliers', 'name', supplier, 'supplier');
    }
  }
  return data;
}

function lookupId(db, table, column, value, label) {
  const row = db
    .prepare(`SELECT id FROM ${quoteIdent(table)} WHERE ${quoteIdent(column)} = ? COLLATE NOCASE`)
    .get(String(value).trim());
  if (!row) throw new ResolveError(`${capitalize(label)} "${value}" does not exist`, 'FOREIGN_KEY');
  return row.id;
}

function lookupItem(db, value) {
  const bySku = db.prepare('SELECT id FROM items WHERE sku = ? COLLATE NOCASE').get(String(value).trim());
  if (bySku) return bySku.id;
  const byName = db.prepare('SELECT id FROM items WHERE name = ? COLLATE NOCASE').all(String(value).trim());
  if (byName.length === 1) return byName[0].id;
  if (byName.length > 1) throw new ResolveError(`More than one item is called "${value}"; use its SKU`, 'AMBIGUOUS');
  throw new ResolveError(`Item "${value}" does not exist`, 'FOREIGN_KEY');
}

function findRows(db, table, rawWhere) {
  const spec = TABLES[table];
  const where = { ...rawWhere };
  if (table === 'items' && (where.category !== undefined || where.category_name !== undefined)) {
    where.category_id = lookupId(db, 'categories', 'name', where.category ?? where.category_name, 'category');
    delete where.category;
    delete where.category_name;
  }
  if (table === 'item_suppliers') {
    if (where.item_sku !== undefined || where.sku !== undefined) {
      where.item_id = lookupId(db, 'items', 'sku', where.item_sku ?? where.sku, 'item');
      delete where.item_sku;
      delete where.sku;
    }
    if (where.supplier !== undefined || where.supplier_name !== undefined) {
      where.supplier_id = lookupId(db, 'suppliers', 'name', where.supplier ?? where.supplier_name, 'supplier');
      delete where.supplier;
      delete where.supplier_name;
    }
  }
  if (table === 'purchase_orders') {
    const item = where.item_sku ?? where.sku ?? where.item ?? where.item_name ?? where.name;
    if (item !== undefined) where.item_id = lookupItem(db, item);
    for (const k of ['item_sku', 'sku', 'item', 'item_name', 'name']) delete where[k];
    if (where.supplier !== undefined || where.supplier_name !== undefined) {
      where.supplier_id = lookupId(db, 'suppliers', 'name', where.supplier ?? where.supplier_name, 'supplier');
      delete where.supplier;
      delete where.supplier_name;
    }
    if (where.status !== undefined) where.status = orderStatus(where.status);
  }

  const clauses = [];
  const values = [];
  for (const [column, value] of Object.entries(where)) {
    if (!spec.lookupColumns.includes(column)) {
      throw new ResolveError(
        `Cannot select ${table} by "${column}"; use one of ${spec.lookupColumns.join(', ')}`,
        'UNKNOWN_COLUMN',
      );
    }
    if (value === null || typeof value === 'object') {
      throw new ResolveError(`where.${column} must be a plain value`, 'INVALID');
    }
    const isText = ['text', 'email'].includes(spec.columns[column]?.type);
    clauses.push(`${quoteIdent(column)} = ?${isText ? ' COLLATE NOCASE' : ''}`);
    values.push(typeof value === 'string' ? value.trim() : value);
  }
  return db
    .prepare(`SELECT * FROM ${quoteIdent(table)} WHERE ${clauses.join(' AND ')} LIMIT ${MAX_MATCHED_ROWS + 1}`)
    .all(...values)
    .slice(0, MAX_MATCHED_ROWS);
}

function computeUpdate(db, spec, table, data, row) {
  const resolved = resolveReferenceNames(db, table, data);
  const changes = {};
  for (const [column, value] of Object.entries(resolved)) {
    const col = spec.columns[column];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (!col || !['number', 'integer'].includes(col.type)) {
        throw new ResolveError(`Relative changes only work on numeric columns (${table}.${column})`, 'TYPE');
      }
      const current = Number(row[column]);
      let next;
      if (value.$mul !== undefined) next = current * Number(value.$mul);
      else if (value.$add !== undefined) next = current + Number(value.$add);
      else if (value.$set !== undefined) next = Number(value.$set);
      else throw new ResolveError(`Unknown change ${JSON.stringify(value)} for ${table}.${column}`, 'INVALID');
      changes[column] = col.type === 'integer' ? Math.round(next) : Math.round(next * 100) / 100;
    } else {
      changes[column] = value;
    }
  }
  coerceTypes(spec, changes);
  return changes;
}

function coerceTypes(spec, data) {
  for (const [column, value] of Object.entries(data)) {
    const col = spec.columns[column];
    if (!col) continue;
    if ((col.type === 'number' || col.type === 'integer') && typeof value === 'string' && value.trim() !== '') {
      const n = Number(value.replace(/[,$₹€£\s]/g, ''));
      if (Number.isFinite(n)) data[column] = n;
    }
    if ((col.type === 'text' || col.type === 'email') && typeof value === 'number') data[column] = String(value);
    if (typeof data[column] === 'string') data[column] = data[column].trim();
  }
}

/** Human-readable one-liner shown in the approval view. */
export function describe(db, op, row) {
  const { table } = op;
  const label = (r) => {
    if (!r) return '';
    if (table === 'items') return `"${r.name}" (${r.sku})`;
    if (table === 'item_suppliers') return linkLabel(db, r);
    return `"${r.name}"`;
  };
  if (op.op === 'INSERT') {
    const d = op.data;
    if (table === 'items') {
      const category = db.prepare('SELECT name FROM categories WHERE id = ?').get(d.category_id)?.name;
      return `Add item "${d.name}" (${d.sku}) at ${formatNumber(d.price)}, stock ${d.stock ?? 0}${category ? `, in ${category}` : ''}`;
    }
    if (table === 'item_suppliers') return `Link ${linkLabel(db, d)}`;
    if (table === 'stock_movements') {
      const item = db.prepare('SELECT name, sku FROM items WHERE id = ?').get(d.item_id);
      const what = item ? `"${item.name}" (${item.sku})` : d.item_id;
      const units = `${Math.abs(d.change)} unit${Math.abs(d.change) === 1 ? '' : 's'}`;
      return `Record ${MOVEMENT_LABEL[d.reason] ?? d.reason} of ${units} ${d.change < 0 ? 'out of' : 'into'} ${what}, stock → ${d.stock_after}`;
    }
    if (table === 'purchase_orders') return `Order ${unitCount(d.quantity)} of ${orderItem(db, d)}${orderSupplier(db, d)}`;
    if (table === 'categories') return `Add category "${d.name}"`;
    return `Add supplier "${d.name}"${d.contact_email ? ` (${d.contact_email})` : ''}`;
  }
  if (op.op === 'DELETE') return `Delete ${singular(table)} ${label(row)}`;
  if (table === 'purchase_orders') {
    const order = { ...row, ...op.data };
    const what = `the order of ${unitCount(order.quantity)} of ${orderItem(db, order)}${orderSupplier(db, order)}`;
    if (op.data.status === 'received') return `Mark ${what} as received`;
    if (op.data.status === 'cancelled') return `Cancel ${what}`;
    const parts = Object.entries(op.data).map(([c, v]) => `${c} ${formatValue(row?.[c])} → ${formatValue(v)}`);
    return `Change ${what}: ${parts.join(', ')}`;
  }
  const parts = Object.entries(op.data).map(([c, v]) => `${c} ${formatValue(row?.[c])} → ${formatValue(v)}`);
  return `Update ${singular(table)} ${label(row)}: ${parts.join(', ')}`;
}

function linkLabel(db, r) {
  const item = db.prepare('SELECT name, sku FROM items WHERE id = ?').get(r.item_id);
  const supplier = db.prepare('SELECT name FROM suppliers WHERE id = ?').get(r.supplier_id);
  return `item ${item ? `"${item.name}"` : r.item_id} ↔ supplier ${supplier ? `"${supplier.name}"` : r.supplier_id}`;
}

const unitCount = (n) => `${n} unit${n === 1 ? '' : 's'}`;
const orderItem = (db, order) => {
  const item = db.prepare('SELECT name, sku FROM items WHERE id = ?').get(order.item_id);
  return item ? `"${item.name}" (${item.sku})` : 'an item';
};
const orderSupplier = (db, order) => {
  const supplier = order.supplier_id ? db.prepare('SELECT name FROM suppliers WHERE id = ?').get(order.supplier_id)?.name : null;
  return supplier ? ` from "${supplier}"` : '';
};

const singular = (t) => ({ categories: 'category', items: 'item', suppliers: 'supplier', item_suppliers: 'link', stock_movements: 'stock movement', purchase_orders: 'purchase order' })[t] ?? t;
const MOVEMENT_LABEL = { sale: 'a sale', delivery: 'a delivery', correction: 'a correction', waste: 'waste', return: 'a return' };
const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const formatNumber = (n) => (typeof n === 'number' ? (Number.isInteger(n) ? String(n) : n.toFixed(2)) : String(n));
const formatValue = (v) => (v === null || v === undefined ? '∅' : typeof v === 'number' ? formatNumber(v) : `"${v}"`);
