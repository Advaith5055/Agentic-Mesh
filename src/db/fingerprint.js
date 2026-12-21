/**
 * A short fingerprint of a replica's business data: every replicated table, every column, rows in
 * primary-key order. Two nodes whose replicas hold the same rows get the same fingerprint, so
 * agents can show that they are looking at the same data.
 */
import { createHash } from 'node:crypto';
import { TABLES } from './schema.js';

export function dataFingerprint(db) {
  const hash = createHash('sha256');
  let rows = 0;
  for (const table of Object.keys(TABLES).sort()) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name).sort();
    const order = TABLES[table].primaryKey.join(', ');
    hash.update(`\n${table}:${columns.join(',')}\n`);
    for (const row of db.prepare(`SELECT ${columns.join(', ')} FROM ${table} ORDER BY ${order}`).raw().iterate()) {
      hash.update(JSON.stringify(row));
      rows += 1;
    }
  }
  return { hash: hash.digest('hex').slice(0, 16), rows };
}

/** Changes each side has that the other has not, from two vector clocks. */
export function clockGap(mine = {}, theirs = {}) {
  let ahead = 0;
  let behind = 0;
  for (const node of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    const a = mine[node] ?? 0;
    const b = theirs[node] ?? 0;
    if (a > b) ahead += a - b;
    else behind += b - a;
  }
  return { ahead, behind };
}
