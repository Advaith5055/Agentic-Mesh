/**
 * Deterministic schema validator: the "firewall" every write passes through, whether it comes
 * from the fast path, a task plan or gossip replay (requirement R4 in the paper).
 *
 * Works on *concrete* operations:
 *   { op: 'INSERT', table, data }            data holds every column, ids included
 *   { op: 'UPDATE', table, key, data }       key is the full primary key, data the new values
 *   { op: 'DELETE', table, key }
 *
 * Returns { ok, errors: [{ code, field, message }] }. Pure JS plus indexed lookups.
 */
import { TABLES } from './schema.js';
import { quoteIdent } from './sql.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const err = (code, field, message) => ({ code, field: field ?? null, message });

export function validateOperation(db, operation) {
  const errors = [];
  if (!operation || typeof operation !== 'object') {
    return { ok: false, errors: [err('INVALID', null, 'Operation must be an object')] };
  }
  const { op, table, data, key } = operation;
  const spec = TABLES[table];
  if (!spec) return { ok: false, errors: [err('UNKNOWN_TABLE', null, `Table "${table}" is not allowed`)] };
  // Repair operations are produced only by conflict resolution, never by plans or requests.
  if (op === 'PUT') {
    validatePut(db, spec, table, data, errors);
    return { ok: errors.length === 0, errors };
  }
  if (op === 'REMOVE') {
    if (checkKey(spec, table, key, errors) && rowExists(db, table, key)) checkRestrict(db, spec, table, key, errors);
    return { ok: errors.length === 0, errors };
  }
  if (!spec.operations.includes(op)) {
    return { ok: false, errors: [err('OPERATION_NOT_ALLOWED', null, `${op} is not allowed on ${table}`)] };
  }

  if (op === 'INSERT') validateInsert(db, spec, table, data, errors);
  else if (op === 'UPDATE') validateUpdate(db, spec, table, key, data, errors);
  else if (op === 'DELETE') validateDelete(db, spec, table, key, errors);

  return { ok: errors.length === 0, errors };
}

function validateInsert(db, spec, table, data, errors) {
  if (!isPlainObject(data)) {
    errors.push(err('INVALID', null, 'INSERT needs a data object'));
    return;
  }
  checkUnknownColumns(spec, table, data, errors);
  for (const [column, col] of Object.entries(spec.columns)) {
    const value = data[column];
    const missing = value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
    if (missing) {
      if (col.required || col.generated) errors.push(err('REQUIRED', column, `${table}.${column} is required`));
      continue;
    }
    checkValue(table, column, col, value, errors);
  }
  if (errors.length) return;

  if (rowExists(db, table, pick(data, spec.primaryKey))) {
    errors.push(err('DUPLICATE_KEY', spec.primaryKey.join(','), `A ${table} row with this key already exists`));
  }
  if (table === 'stock_movements') checkMovementSign(data, errors);
  if (table === 'purchase_orders') {
    if (data.status !== 'ordered') errors.push(err('STATE', 'status', 'A new purchase order starts as "ordered"'));
    if (data.closed_at) errors.push(err('STATE', 'closed_at', 'A new purchase order cannot already be closed'));
  }
  if (errors.length) return;
  checkReferences(db, spec, table, data, errors);
  checkUnique(db, spec, table, data, null, errors);
}

/**
 * A purchase order can only change while it is still "ordered". Receiving or cancelling it closes
 * it for good, on every replica: two nodes that close the same order differently get a conflict.
 */
function checkOrderUpdate(db, key, data, errors) {
  const current = db.prepare('SELECT status FROM purchase_orders WHERE id = ?').get(key.id);
  if (!current) return;
  if (current.status !== 'ordered') {
    errors.push(err('STATE', 'status', `This purchase order was already ${current.status} and cannot be changed`));
    return;
  }
  const closing = data.status === 'received' || data.status === 'cancelled';
  if (closing && !data.closed_at) errors.push(err('REQUIRED', 'closed_at', 'Closing a purchase order needs closed_at'));
  if (!closing && data.closed_at) errors.push(err('STATE', 'closed_at', 'Only a received or cancelled order has closed_at'));
}

/** Sales and waste take stock out, deliveries and returns put it in; corrections go either way. */
export const MOVEMENT_SIGN = { sale: -1, waste: -1, delivery: 1, return: 1, correction: 0 };

function checkMovementSign(data, errors) {
  const sign = MOVEMENT_SIGN[data.reason];
  if (sign && Math.sign(data.change) !== sign) {
    errors.push(err('RANGE', 'change', `A ${data.reason} must ${sign < 0 ? 'take stock out (negative change)' : 'add stock (positive change)'}`));
  }
}

function validateUpdate(db, spec, table, key, data, errors) {
  if (!checkKey(spec, table, key, errors)) return;
  if (!isPlainObject(data) || Object.keys(data).length === 0) {
    errors.push(err('INVALID', null, 'UPDATE needs at least one column to change'));
    return;
  }
  checkUnknownColumns(spec, table, data, errors);
  for (const [column, value] of Object.entries(data)) {
    const col = spec.columns[column];
    if (!col) continue;
    if (spec.primaryKey.includes(column) || col.readOnly) {
      errors.push(err('READ_ONLY', column, `${table}.${column} cannot be changed`));
      continue;
    }
    if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) {
      if (col.required) errors.push(err('REQUIRED', column, `${table}.${column} cannot be empty`));
      continue;
    }
    checkValue(table, column, col, value, errors);
  }
  if (errors.length) return;
  if (!rowExists(db, table, key)) {
    errors.push(err('NOT_FOUND', null, `No ${table} row matches the given key`));
    return;
  }
  if (table === 'purchase_orders') checkOrderUpdate(db, key, data, errors);
  checkReferences(db, spec, table, data, errors);
  checkUnique(db, spec, table, data, key, errors);
}

/** PUT: a complete row. Same value rules as an insert; the row may or may not exist already. */
function validatePut(db, spec, table, data, errors) {
  if (!isPlainObject(data)) {
    errors.push(err('INVALID', null, 'PUT needs a data object with the whole row'));
    return;
  }
  checkUnknownColumns(spec, table, data, errors);
  for (const [column, col] of Object.entries(spec.columns)) {
    const value = data[column];
    const missing = value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
    if (missing) {
      if (col.required || col.generated) errors.push(err('REQUIRED', column, `${table}.${column} is required`));
      continue;
    }
    checkValue(table, column, col, value, errors);
  }
  if (errors.length) return;
  if (table === 'stock_movements') checkMovementSign(data, errors);
  checkReferences(db, spec, table, data, errors);
  checkUnique(db, spec, table, data, pick(data, spec.primaryKey), errors);
}

function validateDelete(db, spec, table, key, errors) {
  if (!checkKey(spec, table, key, errors)) return;
  if (!rowExists(db, table, key)) {
    errors.push(err('NOT_FOUND', null, `No ${table} row matches the given key`));
    return;
  }
  checkRestrict(db, spec, table, key, errors);
}

function checkRestrict(db, spec, table, key, errors) {
  for (const ref of spec.referencedBy) {
    if (ref.onDelete !== 'RESTRICT') continue;
    const count = db
      .prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(ref.table)} WHERE ${quoteIdent(ref.column)} = ?`)
      .get(key.id).n;
    if (count > 0) {
      errors.push(
        err('RESTRICT', null, `Cannot delete: ${count} ${ref.table} row(s) still reference this ${table} row`),
      );
    }
  }
}

function checkKey(spec, table, key, errors) {
  if (!isPlainObject(key)) {
    errors.push(err('KEY', null, `${table} operations need a key object`));
    return false;
  }
  for (const column of spec.primaryKey) {
    if (typeof key[column] !== 'string' || !key[column]) {
      errors.push(err('KEY', column, `Key column ${column} is missing`));
    }
  }
  for (const column of Object.keys(key)) {
    if (!spec.primaryKey.includes(column)) errors.push(err('KEY', column, `${column} is not part of the key`));
  }
  return errors.length === 0;
}

function checkUnknownColumns(spec, table, data, errors) {
  for (const column of Object.keys(data)) {
    if (!spec.columns[column]) errors.push(err('UNKNOWN_COLUMN', column, `${table} has no column "${column}"`));
  }
}

function checkValue(table, column, col, value, errors) {
  const where = `${table}.${column}`;
  switch (col.type) {
    case 'uuid':
      if (typeof value !== 'string' || !UUID_RE.test(value)) errors.push(err('TYPE', column, `${where} must be a UUID`));
      return;
    case 'timestamp':
      if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
        errors.push(err('TYPE', column, `${where} must be an ISO timestamp`));
      }
      return;
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push(err('TYPE', column, `${where} must be a number`));
        return;
      }
      if (col.type === 'integer' && !Number.isInteger(value)) {
        errors.push(err('TYPE', column, `${where} must be a whole number`));
      }
      if (col.exclusiveMin !== undefined && !(value > col.exclusiveMin)) {
        errors.push(err('RANGE', column, `${where} must be greater than ${col.exclusiveMin}`));
      }
      if (col.min !== undefined && value < col.min) errors.push(err('RANGE', column, `${where} must be at least ${col.min}`));
      if (col.max !== undefined && value > col.max) errors.push(err('RANGE', column, `${where} must be at most ${col.max}`));
      if (col.notZero && value === 0) errors.push(err('RANGE', column, `${where} cannot be 0`));
      return;
    }
    case 'email':
    case 'text': {
      if (typeof value !== 'string') {
        errors.push(err('TYPE', column, `${where} must be text`));
        return;
      }
      if (col.maxLength && value.length > col.maxLength) {
        errors.push(err('LENGTH', column, `${where} must be at most ${col.maxLength} characters`));
      }
      if (col.pattern && !col.pattern.test(value)) {
        errors.push(err('PATTERN', column, `${where} has an invalid format`));
      }
      if (col.enum && !col.enum.includes(value)) {
        errors.push(err('ENUM', column, `${where} must be one of ${col.enum.join(', ')}`));
      }
      if (col.type === 'email' && !EMAIL_RE.test(value)) {
        errors.push(err('PATTERN', column, `${where} must be an email address`));
      }
      return;
    }
    default:
      errors.push(err('TYPE', column, `${where} has an unsupported type`));
  }
}

function checkReferences(db, spec, table, data, errors) {
  for (const [column, col] of Object.entries(spec.columns)) {
    if (!col.references || data[column] === undefined || data[column] === null) continue;
    const { table: refTable, column: refColumn } = col.references;
    const found = db
      .prepare(`SELECT 1 FROM ${quoteIdent(refTable)} WHERE ${quoteIdent(refColumn)} = ?`)
      .get(data[column]);
    if (!found) {
      errors.push(err('FOREIGN_KEY', column, `${table}.${column} points to a row in ${refTable} that does not exist`));
    }
  }
}

function checkUnique(db, spec, table, data, excludeKey, errors) {
  for (const [column, col] of Object.entries(spec.columns)) {
    if (!col.unique || data[column] === undefined || data[column] === null) continue;
    const row = db
      .prepare(`SELECT ${spec.primaryKey.map(quoteIdent).join(', ')} FROM ${quoteIdent(table)} WHERE ${quoteIdent(column)} = ?`)
      .get(data[column]);
    if (row && !(excludeKey && spec.primaryKey.every((k) => row[k] === excludeKey[k]))) {
      errors.push(err('UNIQUE', column, `${table}.${column} "${data[column]}" is already used`));
    }
  }
}

export function rowExists(db, table, key) {
  const spec = TABLES[table];
  const where = spec.primaryKey.map((c) => `${quoteIdent(c)} = ?`).join(' AND ');
  return Boolean(
    db.prepare(`SELECT 1 FROM ${quoteIdent(table)} WHERE ${where}`).get(...spec.primaryKey.map((c) => key[c])),
  );
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj[k]]));
