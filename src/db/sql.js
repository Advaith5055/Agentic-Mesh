/**
 * Turns concrete, already-validated operations into parameterized SQL. Table and column names
 * come only from the schema allowlist; values are always bound parameters.
 */
import { TABLES } from './schema.js';

export const quoteIdent = (name) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unsafe identifier: ${name}`);
  return `"${name}"`;
};

export function applyOperation(db, operation) {
  const { op, table, data, key } = operation;
  const spec = TABLES[table];
  if (!spec) throw new Error(`Unknown table ${table}`);

  if (op === 'INSERT') {
    const columns = Object.keys(spec.columns).filter((c) => data[c] !== undefined);
    const sql = `INSERT INTO ${quoteIdent(table)} (${columns.map(quoteIdent).join(', ')}) VALUES (${columns
      .map(() => '?')
      .join(', ')})`;
    return db.prepare(sql).run(...columns.map((c) => data[c]));
  }

  // Repair operations (conflict resolution): state-setting, so they give the same result on a
  // replica that has the row, has a different version of it, or does not have it.
  if (op === 'PUT') {
    const columns = Object.keys(spec.columns).filter((c) => data[c] !== undefined);
    const rest = columns.filter((c) => !spec.primaryKey.includes(c));
    const sql =
      `INSERT INTO ${quoteIdent(table)} (${columns.map(quoteIdent).join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) ` +
      `ON CONFLICT (${spec.primaryKey.map(quoteIdent).join(', ')}) ` +
      (rest.length ? `DO UPDATE SET ${rest.map((c) => `${quoteIdent(c)} = excluded.${quoteIdent(c)}`).join(', ')}` : 'DO NOTHING');
    return db.prepare(sql).run(...columns.map((c) => data[c]));
  }

  const keyWhere = spec.primaryKey.map((c) => `${quoteIdent(c)} = ?`).join(' AND ');
  const keyValues = spec.primaryKey.map((c) => key[c]);

  if (op === 'REMOVE') return db.prepare(`DELETE FROM ${quoteIdent(table)} WHERE ${keyWhere}`).run(...keyValues);

  if (op === 'UPDATE') {
    const columns = Object.keys(data).filter((c) => spec.columns[c]);
    const sql = `UPDATE ${quoteIdent(table)} SET ${columns.map((c) => `${quoteIdent(c)} = ?`).join(', ')} WHERE ${keyWhere}`;
    const result = db.prepare(sql).run(...columns.map((c) => data[c]), ...keyValues);
    if (result.changes !== 1) throw new Error(`UPDATE on ${table} changed ${result.changes} rows, expected 1`);
    return result;
  }

  if (op === 'DELETE') {
    const result = db.prepare(`DELETE FROM ${quoteIdent(table)} WHERE ${keyWhere}`).run(...keyValues);
    if (result.changes !== 1) throw new Error(`DELETE on ${table} changed ${result.changes} rows, expected 1`);
    return result;
  }

  throw new Error(`Unsupported operation ${op}`);
}

export function getRow(db, table, key) {
  const spec = TABLES[table];
  const where = spec.primaryKey.map((c) => `${quoteIdent(c)} = ?`).join(' AND ');
  return db.prepare(`SELECT * FROM ${quoteIdent(table)} WHERE ${where}`).get(...spec.primaryKey.map((c) => key[c]));
}
