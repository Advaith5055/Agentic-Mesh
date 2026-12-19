import { openDatabase } from '../src/db/database.js';
import { Replicator } from '../src/mesh/replication.js';
import { resolveIntent } from '../src/db/resolver.js';

export function makeReplica(nodeId) {
  const db = openDatabase(':memory:');
  const replicator = new Replicator({ db, nodeId });
  return { db, replicator, nodeId };
}

/** Resolve intent ops against the node's own DB and commit them locally. */
export function commitIntent(replica, intents) {
  const ops = [];
  replica.db.transaction(() => {
    for (const intent of intents) {
      for (const { op } of resolveIntent(replica.db, intent)) {
        ops.push(op);
      }
    }
  })();
  return replica.replicator.commitLocal(ops);
}

export const seedCategory = (replica, name = 'Beverages') =>
  commitIntent(replica, [{ op: 'INSERT', table: 'categories', data: { name } }]);

export const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(predicate, { timeout = 5000, interval = 20, message = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await predicate()) return;
    await wait(interval);
  }
  throw new Error(`Timed out waiting for ${message}`);
}
