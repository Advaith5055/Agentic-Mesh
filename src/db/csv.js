/**
 * CSV export of the application tables and CSV import of items.
 *
 * Export writes RFC 4180 text (CRLF, quotes doubled) with the names a person reads (category and
 * supplier names, item SKUs) instead of ids, so the items file can be edited in a spreadsheet and
 * imported again. Text that a spreadsheet would run as a formula is prefixed with an apostrophe.
 *
 * Import is planned first and committed second: the plan lists what would be created and changed,
 * with every problem by line, and nothing is written unless the whole file is clean. The changes
 * are ordinary intent operations, so they pass the same validator and replicate like any other.
 */
import { speculativeValidate } from '../agents/speculative.js';

export const MAX_IMPORT_ROWS = 1000;

// ---------------------------------------------------------------- writing

const FORMULA = /^[=+\-@\t\r]/;

function cell(value) {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'number' ? String(value) : String(value);
  // Only text can be a formula; a negative number such as a sale of -3 is left alone.
  if (typeof value !== 'number' && FORMULA.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(columns, rows) {
  const lines = [columns.map(cell).join(',')];
  for (const row of rows) lines.push(columns.map((c) => cell(row[c])).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

/** What each table exports: readable columns, in an order that makes sense in a spreadsheet. */
export const EXPORTS = {
  items: {
    columns: ['sku', 'name', 'category', 'price', 'stock', 'reorder_level', 'created_at'],
    sql: 'SELECT i.sku, i.name, c.name AS category, i.price, i.stock, i.reorder_level, i.created_at FROM items i JOIN categories c ON c.id = i.category_id ORDER BY c.name, i.name, i.sku',
  },
  categories: {
    columns: ['name', 'description', 'items', 'created_at'],
    sql: 'SELECT c.name, c.description, (SELECT COUNT(*) FROM items i WHERE i.category_id = c.id) AS items, c.created_at FROM categories c ORDER BY c.name',
  },
  suppliers: {
    columns: ['name', 'contact_email', 'created_at'],
    sql: 'SELECT name, contact_email, created_at FROM suppliers ORDER BY name',
  },
  item_suppliers: {
    columns: ['item_sku', 'item_name', 'supplier'],
    sql: 'SELECT i.sku AS item_sku, i.name AS item_name, s.name AS supplier FROM item_suppliers l JOIN items i ON i.id = l.item_id JOIN suppliers s ON s.id = l.supplier_id ORDER BY i.name, s.name',
  },
  stock_movements: {
    columns: ['occurred_at', 'item_sku', 'item_name', 'reason', 'change', 'stock_after', 'note'],
    sql: 'SELECT m.occurred_at, i.sku AS item_sku, i.name AS item_name, m.reason, m.change, m.stock_after, m.note FROM stock_movements m JOIN items i ON i.id = m.item_id ORDER BY m.occurred_at, m.rowid',
  },
  purchase_orders: {
    columns: ['ordered_at', 'item_sku', 'item_name', 'supplier', 'quantity', 'status', 'closed_at', 'note'],
    sql: 'SELECT o.ordered_at, i.sku AS item_sku, i.name AS item_name, s.name AS supplier, o.quantity, o.status, o.closed_at, o.note FROM purchase_orders o JOIN items i ON i.id = o.item_id LEFT JOIN suppliers s ON s.id = o.supplier_id ORDER BY o.ordered_at, o.rowid',
  },
};

export function exportTable(db, table) {
  const spec = EXPORTS[table];
  if (!spec) return null;
  const rows = db.prepare(spec.sql).all();
  return { csv: toCsv(spec.columns, rows), rows: rows.length };
}

// ---------------------------------------------------------------- reading

/** Parses CSV text into rows of strings. Accepts commas, semicolons or tabs, quotes, CRLF or LF, and a BOM. */
export function parseCsv(input) {
  const text = String(input ?? '').replace(/^﻿/, '');
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const count = (ch) => firstLine.split(ch).length - 1;
  const delimiter = count('\t') > count(',') && count('\t') >= count(';') ? '\t' : count(';') > count(',') ? ';' : ',';
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  const endRow = () => {
    row.push(field);
    if (row.length > 1 || row[0].trim() !== '') rows.push({ line: rowLine, cells: row });
    row = [];
    field = '';
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else {
        if (ch === '\n') line++;
        field += ch;
      }
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRow();
      line++;
      rowLine = line;
    } else field += ch;
  }
  if (quoted) throw new CsvError(`A quoted value that starts on line ${rowLine} is never closed`);
  if (field !== '' || row.length) endRow();
  return rows;
}

export class CsvError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
    this.code = 'BAD_CSV';
  }
}

const HEADER_ALIASES = {
  sku: 'sku', code: 'sku', item_sku: 'sku',
  name: 'name', item: 'name', item_name: 'name', product: 'name',
  price: 'price', unit_price: 'price',
  stock: 'stock', quantity: 'stock', qty: 'stock', in_stock: 'stock',
  reorder_level: 'reorder_level', reorder_at: 'reorder_level', reorder_point: 'reorder_level', reorder: 'reorder_level',
  category: 'category', category_name: 'category',
};
const SKU = /^[A-Za-z0-9._-]{1,40}$/;
/** "1,299.50", "1299.5", and the decimal commas a European spreadsheet writes: "2,50", "1.299,50". */
export function number(text) {
  let t = String(text).replace(/[$₹€£\s]/g, '');
  if (/^-?\d{1,3}(\.\d{3})+,\d+$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
  else if (/^-?\d+,\d{1,2}$/.test(t)) t = t.replace(',', '.');
  else t = t.replace(/,/g, '');
  return t === '' ? Number.NaN : Number(t);
}

/**
 * Plans an item import. Rows are matched to existing items by SKU: a new SKU is added (it needs a
 * name, price and category), an existing one has only its changed values updated. A changed stock
 * is recorded as a correction in the movement ledger. Categories that do not exist are created.
 *
 * @returns {{ ok, rows, columns, ignored, creates, updates, unchanged, newCategories, errors, operations }}
 */
export function planItemImport(db, text) {
  const parsed = parseCsv(text);
  if (parsed.length === 0) throw new CsvError('The file is empty');
  const header = parsed[0].cells.map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, '_'));
  const columns = header.map((h) => HEADER_ALIASES[h] ?? null);
  const ignored = parsed[0].cells.map((h) => h.trim()).filter((h, i) => h && !columns[i] && header[i] !== 'created_at');
  if (!columns.includes('sku')) throw new CsvError('The first line must name the columns, and one of them must be "sku"');
  for (const name of new Set(columns.filter(Boolean))) {
    if (columns.filter((c) => c === name).length > 1) throw new CsvError(`Two columns both mean "${name}"`);
  }
  const data = parsed.slice(1);
  if (data.length > MAX_IMPORT_ROWS) throw new CsvError(`A file may have at most ${MAX_IMPORT_ROWS} rows (this one has ${data.length})`);

  const existing = new Map(
    db
      .prepare('SELECT i.sku, i.name, i.price, i.stock, i.reorder_level, c.name AS category FROM items i JOIN categories c ON c.id = i.category_id')
      .all()
      .map((r) => [r.sku.toLowerCase(), r]),
  );
  const categories = new Map(db.prepare('SELECT name FROM categories').all().map((r) => [r.name.toLowerCase(), r.name]));
  const errors = [];
  const creates = [];
  const updates = [];
  const newCategories = [];
  const itemOps = [];
  const seen = new Map();
  let unchanged = 0;

  for (const { line, cells } of data) {
    const row = {};
    columns.forEach((name, i) => {
      // Undo the apostrophe the export puts in front of formula-like text.
      const value = (cells[i] ?? '').trim().replace(/^'(?=[=+\-@])/, '');
      if (name && value !== '') row[name] = value;
    });
    const fail = (message) => errors.push({ line, sku: row.sku ?? null, message });
    if (!row.sku) {
      fail('This row has no SKU');
      continue;
    }
    if (!SKU.test(row.sku)) {
      fail(`"${row.sku}" is not a valid SKU (letters, digits, dot, dash and underscore, up to 40)`);
      continue;
    }
    const key = row.sku.toLowerCase();
    if (seen.has(key)) {
      fail(`SKU ${row.sku} is already on line ${seen.get(key)}`);
      continue;
    }
    seen.set(key, line);

    const values = {};
    let bad = false;
    for (const [field, whole, min] of [['price', false, null], ['stock', true, 0], ['reorder_level', true, 0]]) {
      if (row[field] === undefined) continue;
      const n = number(row[field]);
      if (!Number.isFinite(n) || (whole && !Number.isInteger(n)) || (min !== null && n < min) || (field === 'price' && !(n > 0))) {
        fail(field === 'price' ? `Price "${row.price}" must be a number greater than 0` : `${field === 'stock' ? 'Stock' : 'Reorder level'} "${row[field]}" must be a whole number, 0 or more`);
        bad = true;
      } else values[field] = n;
    }
    if (bad) continue;
    if (row.name !== undefined) values.name = row.name;
    if (row.category !== undefined) {
      const known = categories.get(row.category.toLowerCase());
      if (!known) {
        categories.set(row.category.toLowerCase(), row.category);
        newCategories.push(row.category);
      }
      values.category = known ?? categories.get(row.category.toLowerCase());
    }

    const current = existing.get(key);
    if (!current) {
      const missing = ['name', 'price', 'category'].filter((f) => values[f] === undefined);
      if (missing.length) {
        fail(`${row.sku} is a new item, so it needs ${missing.join(', ')}`);
        continue;
      }
      creates.push({ line, sku: row.sku, name: values.name, category: values.category, price: values.price, stock: values.stock ?? 0 });
      itemOps.push({ line, op: { op: 'INSERT', table: 'items', data: { sku: row.sku, ...values } } });
      continue;
    }
    const changes = {};
    for (const [field, value] of Object.entries(values)) {
      const before = current[field];
      const same = typeof value === 'number' ? Number(before) === value : String(before).toLowerCase() === String(value).toLowerCase() && (field !== 'name' || before === value);
      if (!same) changes[field] = { from: before, to: value };
    }
    if (Object.keys(changes).length === 0) {
      unchanged++;
      continue;
    }
    updates.push({ line, sku: current.sku, name: current.name, changes });
    itemOps.push({ line, op: { op: 'UPDATE', table: 'items', where: { sku: current.sku }, data: Object.fromEntries(Object.entries(changes).map(([f, c]) => [f, c.to])) } });
  }

  const categoryOps = newCategories.map((name) => ({ line: null, op: { op: 'INSERT', table: 'categories', data: { name } } }));
  const planned = [...categoryOps, ...itemOps];
  // The same check the commit will make, so the preview cannot promise something that then fails.
  if (errors.length === 0 && planned.length) {
    const check = speculativeValidate(db, planned.map((p) => p.op), { maxSteps: planned.length, maxRows: planned.length * 3 });
    for (const e of check.errors) errors.push({ line: planned[e.step]?.line ?? null, sku: planned[e.step]?.op.data?.sku ?? planned[e.step]?.op.where?.sku ?? null, message: e.message });
  }
  errors.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  return {
    ok: errors.length === 0,
    rows: data.length,
    columns: [...new Set(columns.filter(Boolean))],
    ignored,
    creates,
    updates,
    unchanged,
    newCategories,
    errors,
    operations: errors.length ? [] : planned.map((p) => p.op),
  };
}
