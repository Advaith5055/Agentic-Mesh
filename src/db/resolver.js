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
 * Names are accepted in place of ids (category -> category_id, item_sku / supplier -> link ids).
 * The resolver reads the database it is given, so inside a savepoint it sees rows created by
 * earlier steps of the same plan.
 */
import { randomUUID } from 'node:crypto';
import { TABLES } from './schema.js';
import { quoteIdent } from './sql.js';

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

  if (intent.op === 'INSERT') {
    const data = resolveReferenceNames(db, intent.table, intent.data);
    coerceTypes(spec, data);
    if (spec.columns.id && !data.id) data.id = uuid();
    if (spec.columns.created_at && !data.created_at) data.created_at = now();
    for (const [column, col] of Object.entries(spec.columns)) {
      if (data[column] === undefined && col.default !== undefined) data[column] = col.default;
    }
    const op = { op: 'INSERT', table: intent.table, data };
    return [{ op, before: null, description: describe(db, op, null) }];
  }

  if (!intent.where || Object.keys(intent.where).length === 0) {
    throw new ResolveError(`${intent.op} on ${intent.table} needs a "where" object`, 'KEY');
  }
  const rows = findRows(db, intent.table, intent.where);
  if (rows.length === 0) {
    throw new ResolveError(`No ${intent.table} row matches ${JSON.stringify(intent.where)}`, 'NOT_FOUND');
  }

  return rows.map((row) => {
    const key = Object.fromEntries(spec.primaryKey.map((c) => [c, row[c]]));
    if (intent.op === 'DELETE') {
      const op = { op: 'DELETE', table: intent.table, key };
      return { op, before: row, description: describe(db, op, row) };
    }
    const changes = computeUpdate(db, spec, intent.table, intent.data, row);
    const before = Object.fromEntries(Object.keys(changes).map((c) => [c, row[c]]));
    const op = { op: 'UPDATE', table: intent.table, key, data: changes };
    return { op, before, description: describe(db, op, row) };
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
    if (table === 'categories') return `Add category "${d.name}"`;
    return `Add supplier "${d.name}"${d.contact_email ? ` (${d.contact_email})` : ''}`;
  }
  if (op.op === 'DELETE') return `Delete ${singular(table)} ${label(row)}`;
  const parts = Object.entries(op.data).map(([c, v]) => `${c} ${formatValue(row?.[c])} → ${formatValue(v)}`);
  return `Update ${singular(table)} ${label(row)}: ${parts.join(', ')}`;
}

function linkLabel(db, r) {
  const item = db.prepare('SELECT name, sku FROM items WHERE id = ?').get(r.item_id);
  const supplier = db.prepare('SELECT name FROM suppliers WHERE id = ?').get(r.supplier_id);
  return `item ${item ? `"${item.name}"` : r.item_id} ↔ supplier ${supplier ? `"${supplier.name}"` : r.supplier_id}`;
}

const singular = (t) => ({ categories: 'category', items: 'item', suppliers: 'supplier', item_suppliers: 'link' })[t] ?? t;
const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const formatNumber = (n) => (typeof n === 'number' ? (Number.isInteger(n) ? String(n) : n.toFixed(2)) : String(n));
const formatValue = (v) => (v === null || v === undefined ? '∅' : typeof v === 'number' ? formatNumber(v) : `"${v}"`);
