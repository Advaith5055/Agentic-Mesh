/**
 * Conflict resolution. A conflict is a write from another node that this node refused (see the
 * Algorithm 1 deviation in replication.js). Until someone resolves it, the two nodes hold
 * different data for that row.
 *
 * A person picks one of up to three outcomes, and this module turns the choice into repair
 * operations (PUT / REMOVE) that are committed and replicated like any other write:
 *
 *   mine    every node ends with this node's version
 *   theirs  every node ends with the other node's version
 *   both    (two new rows that clash on a unique value, e.g. the same SKU) keep both rows and
 *           give one of them a new value
 *
 * "Their version" is rebuilt from the refused entries in this node's own ledger, so resolving
 * needs no extra messages and works while the other node is offline; it catches up later.
 */
import { TABLES } from '../db/schema.js';
import { getRow, quoteIdent } from '../db/sql.js';
import { parseJson } from '../db/database.js';
import { labelFor } from '../db/history.js';

export class ResolutionError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const ROW_ID = "COALESCE(json_extract(row_data, '$.key.id'), json_extract(row_data, '$.data.id'))";
const hasId = (table) => TABLES[table]?.primaryKey.length === 1 && TABLES[table].primaryKey[0] === 'id';
const keyOf = (table, row) => Object.fromEntries(TABLES[table].primaryKey.map((c) => [c, row[c]]));
const put = (table, row) => ({ op: 'PUT', table, key: keyOf(table, row), data: { ...row } });
const remove = (table, row) => ({ op: 'REMOVE', table, key: keyOf(table, row) });

function loadConflict(db, id) {
  const row = db.prepare('SELECT * FROM mesh_conflicts WHERE id = ?').get(id);
  if (!row) throw new ResolutionError(404, 'NOT_FOUND', 'No conflict with that id');
  const data = parseJson(row.row_data, {});
  return { ...row, resolved: Boolean(row.resolved), row_data: data, row_id: data.key?.id ?? data.data?.id ?? null };
}

/** The other node's version of a row: this node's copy (if any) plus the entries it refused. */
function theirVersion(db, table, id) {
  let row = getRow(db, table, { id }) ?? null;
  let deleted = false;
  const refused = db.prepare(`SELECT operation, row_data FROM mesh_log WHERE table_name = ? AND ${ROW_ID} = ? AND status = 'rejected' ORDER BY seq`).all(table, id);
  for (const entry of refused) {
    const { data } = parseJson(entry.row_data, {});
    if (entry.operation === 'INSERT' || entry.operation === 'PUT') {
      row = { ...data };
      deleted = false;
    } else if (entry.operation === 'UPDATE') {
      if (row) row = { ...row, ...data };
    } else {
      row = null;
      deleted = true;
    }
  }
  return { row, deleted };
}

/** Rows under `id` that the other node created and this node refused (movements, supplier links). */
function theirDependents(db, table, id) {
  const out = [];
  for (const ref of TABLES[table].referencedBy) {
    const refused = db
      .prepare(`SELECT operation, row_data FROM mesh_log WHERE table_name = ? AND status = 'rejected' AND operation IN ('INSERT', 'PUT') AND json_extract(row_data, ?) = ? ORDER BY seq`)
      .all(ref.table, `$.data.${ref.column}`, id);
    const seen = new Set();
    for (const entry of refused) {
      const { data } = parseJson(entry.row_data, {});
      const key = JSON.stringify(keyOf(ref.table, data));
      if (seen.has(key) || getRow(db, ref.table, keyOf(ref.table, data))) continue;
      seen.add(key);
      const row = hasId(ref.table) ? theirVersion(db, ref.table, data.id).row : data;
      if (row) out.push(put(ref.table, row), ...theirDependents(db, ref.table, row.id ?? ''));
    }
  }
  return out;
}

/** This node's row and everything under it, so a node that lacks them ends up with all of it. */
function withDescendants(db, table, row) {
  const out = [put(table, row)];
  if (!hasId(table)) return out;
  for (const ref of TABLES[table].referencedBy) {
    const children = db.prepare(`SELECT * FROM ${quoteIdent(ref.table)} WHERE ${quoteIdent(ref.column)} = ? ORDER BY rowid`).all(row.id);
    for (const child of children) out.push(...withDescendants(db, ref.table, child));
  }
  return out;
}

/** Local rows that hold a unique value the other node's row also wants. */
function clashes(db, table, theirs) {
  if (!theirs) return [];
  const spec = TABLES[table];
  const found = [];
  for (const [column, col] of Object.entries(spec.columns)) {
    if (!col.unique || theirs[column] === undefined || theirs[column] === null) continue;
    const row = db.prepare(`SELECT * FROM ${quoteIdent(table)} WHERE ${quoteIdent(column)} = ?`).get(theirs[column]);
    if (row && !spec.primaryKey.every((k) => row[k] === theirs[k])) found.push({ column, value: theirs[column], row });
  }
  return found;
}

/** A free value close to the clashing one: LAMP-01 -> LAMP-02, "Tools" -> "Tools 2". */
function suggestValue(db, table, column, value) {
  const taken = (v) => Boolean(db.prepare(`SELECT 1 FROM ${quoteIdent(table)} WHERE ${quoteIdent(column)} = ?`).get(v));
  const match = /^(.*?)(\d+)$/.exec(String(value));
  for (let i = 1; i < 500; i++) {
    const next = match ? `${match[1]}${String(Number(match[2]) + i).padStart(match[2].length, '0')}` : `${value}${column === 'sku' ? '-' : ' '}${i + 1}`;
    if (!taken(next)) return next;
  }
  return `${value}-${Date.now().toString(36)}`;
}

function analyse(db, conflict) {
  const table = conflict.table_name;
  if (!hasId(table) || !conflict.row_id) return { table, simple: true, theirs: { row: conflict.row_data.data ?? null, deleted: false }, mine: null, clash: [] };
  const theirs = theirVersion(db, table, conflict.row_id);
  const mine = getRow(db, table, { id: conflict.row_id }) ?? null;
  const isNewRow = conflict.operation === 'INSERT' || conflict.operation === 'PUT';
  return { table, simple: false, theirs, mine, isNewRow, clash: isNewRow ? clashes(db, table, theirs.row) : [] };
}

/** Everything the resolve dialog shows: both versions, what clashes, and the possible outcomes. */
export function conflictDetail(db, id, { names = {} } = {}) {
  const conflict = loadConflict(db, id);
  const a = analyse(db, conflict);
  const peer = names[conflict.peer_id]?.name ?? conflict.peer_id;
  const theirLabel = labelFor(db, a.table, a.theirs.row) ?? 'the row';
  const clash = a.clash[0] ?? null;
  const mineRow = clash?.row ?? a.mine;
  const mineLabel = labelFor(db, a.table, mineRow) ?? 'the row';
  const choices = [];
  if (!conflict.resolved && !a.simple) {
    if (a.isNewRow) {
      choices.push({
        id: 'mine',
        label: clash ? `Keep “${mineLabel}”` : `Discard “${theirLabel}”`,
        effect: clash ? `Every node keeps “${mineLabel}”. “${theirLabel}” is removed from ${peer}, with its stock movements and supplier links.` : `“${theirLabel}” is removed from ${peer}. This node never accepted it.`,
      });
      choices.push({
        id: 'theirs',
        label: clash ? `Keep “${theirLabel}”` : `Accept “${theirLabel}”`,
        effect: clash ? `Every node keeps “${theirLabel}”. “${mineLabel}” is removed from this node, with its stock movements and supplier links.` : `This node adds “${theirLabel}” as ${peer} has it. This only works once whatever blocked it is fixed.`,
      });
      if (clash) {
        choices.push({
          id: 'both',
          label: 'Keep both',
          effect: `Both rows stay on every node. One of them gets a new ${clash.column === 'sku' ? 'SKU' : clash.column}.`,
          column: clash.column,
          value: clash.value,
          suggestion: suggestValue(db, a.table, clash.column, clash.value),
        });
      }
    } else if (conflict.operation === 'DELETE' || conflict.operation === 'REMOVE') {
      choices.push({ id: 'mine', label: 'Keep the row', effect: `${peer} gets “${mineLabel}” back, with everything under it.` });
      choices.push({ id: 'theirs', label: 'Delete it here too', effect: `“${mineLabel}” is deleted on this node. This only works once nothing else refers to it.` });
    } else {
      choices.push({ id: 'mine', label: 'Keep this node’s values', effect: `${peer} gets this node’s version of “${mineLabel}”.` });
      choices.push({ id: 'theirs', label: `Use ${peer}’s values`, effect: `This node takes ${peer}’s version of the row.` });
    }
  }
  return {
    conflict: {
      id: conflict.id,
      detected_at: conflict.detected_at,
      peer_id: conflict.peer_id,
      peer_name: peer,
      table: a.table,
      operation: conflict.operation,
      reason: conflict.reason,
      resolved: conflict.resolved,
      resolution: conflict.resolution,
    },
    theirs: { row: a.theirs.row, deleted: a.theirs.deleted, label: theirLabel },
    mine: { row: mineRow, label: mineRow ? mineLabel : null, same_row: Boolean(a.mine) },
    clash: clash ? { column: clash.column, value: clash.value } : null,
    choices,
  };
}

/** The repair operations for a choice. Throws ResolutionError when the choice does not apply. */
export function planResolution(db, id, { choice, rename = null } = {}) {
  const conflict = loadConflict(db, id);
  if (conflict.resolved) throw new ResolutionError(409, 'ALREADY_RESOLVED', 'This conflict is already resolved');
  const a = analyse(db, conflict);
  if (a.simple) throw new ResolutionError(422, 'NOT_RESOLVABLE', 'This kind of row is settled through the item or supplier it belongs to; resolve that conflict, or mark this one reviewed');
  const table = a.table;
  const theirs = a.theirs.row;
  const stub = { id: conflict.row_id };
  const ops = [];
  let summary;

  if (choice === 'mine') {
    if (a.isNewRow) {
      ops.push(remove(table, stub));
      for (const c of a.clash) ops.push(...withDescendants(db, table, c.row));
      summary = a.clash.length ? `Kept this node's row; removed the other node's` : `Discarded the other node's new row`;
    } else if (a.mine) {
      const restore = conflict.operation === 'DELETE' || conflict.operation === 'REMOVE';
      ops.push(...(restore ? withDescendants(db, table, a.mine) : [put(table, a.mine)]));
      summary = restore ? 'Kept the row; restored it on the other node' : `Kept this node's values`;
    } else {
      ops.push(remove(table, stub));
      summary = 'The row does not exist here; removed it on the other node';
    }
  } else if (choice === 'theirs') {
    if (a.theirs.deleted || !theirs) {
      if (!a.theirs.deleted) throw new ResolutionError(422, 'UNKNOWN_VERSION', 'This node does not know the other node’s version of the row');
      ops.push(remove(table, stub));
      summary = 'Deleted the row here as well';
    } else {
      for (const c of a.clash) ops.push(remove(table, c.row));
      ops.push(put(table, theirs), ...theirDependents(db, table, conflict.row_id));
      summary = a.clash.length ? `Kept the other node's row; removed this node's` : `Took the other node's version`;
    }
  } else if (choice === 'both') {
    const clash = a.clash[0];
    if (!clash || !theirs) throw new ResolutionError(422, 'NOT_APPLICABLE', 'Keeping both only applies when two new rows clash on a unique value');
    const value = typeof rename?.value === 'string' ? rename.value.trim() : rename?.value;
    if (value === undefined || value === null || value === '') throw new ResolutionError(400, 'BAD_REQUEST', `Give the new ${clash.column}`);
    if (value === clash.value) throw new ResolutionError(422, 'SAME_VALUE', `The new ${clash.column} must differ from “${clash.value}”`);
    const target = rename?.target === 'mine' ? 'mine' : 'theirs';
    const theirOps = (row) => [put(table, row), ...theirDependents(db, table, conflict.row_id)];
    if (target === 'theirs') ops.push(...theirOps({ ...theirs, [clash.column]: value }), ...withDescendants(db, table, clash.row));
    else ops.push(...withDescendants(db, table, { ...clash.row, [clash.column]: value }), ...theirOps(theirs));
    summary = `Kept both rows; ${target === 'theirs' ? 'the other node’s' : 'this node’s'} row now has ${clash.column} “${value}”`;
  } else {
    throw new ResolutionError(400, 'BAD_REQUEST', 'choice must be "mine", "theirs" or "both"');
  }
  return { conflict, operations: ops, summary };
}
