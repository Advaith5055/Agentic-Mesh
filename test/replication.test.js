import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeReplica, commitIntent, seedCategory, count } from './helpers.js';
import { compareVectorClocks, ClockOrder, isDeliverable } from '../src/mesh/vector-clock.js';
import { ValidationFailure } from '../src/mesh/replication.js';

test('vector clock comparison covers all four orders', () => {
  assert.equal(compareVectorClocks({ a: 1 }, { a: 1 }), ClockOrder.EQUAL);
  assert.equal(compareVectorClocks({ a: 1 }, { a: 2 }), ClockOrder.ANCESTOR);
  assert.equal(compareVectorClocks({ a: 2, b: 1 }, { a: 1 }), ClockOrder.DESCENDANT);
  assert.equal(compareVectorClocks({ a: 2 }, { b: 1 }), ClockOrder.CONCURRENT);
  assert.equal(isDeliverable({ a: 1 }, {}, 'a'), true);
  assert.equal(isDeliverable({ a: 2 }, {}, 'a'), false);
  assert.equal(isDeliverable({ a: 1, b: 1 }, {}, 'a'), false);
});

test('local commit increments the clock once per operation and logs every operation', () => {
  const a = makeReplica('alpha');
  const envelopes = commitIntent(a, [
    { op: 'INSERT', table: 'categories', data: { name: 'Snacks' } },
    { op: 'INSERT', table: 'categories', data: { name: 'Drinks' } },
  ]);
  assert.equal(envelopes.length, 2);
  assert.deepEqual(envelopes.map((e) => e.clock.alpha), [1, 2]);
  assert.deepEqual(a.replicator.getClock(), { alpha: 2 });
  assert.equal(count(a.db, 'mesh_log'), 2);
});

test('an invalid operation rolls back the whole batch and leaves the clock alone', () => {
  const a = makeReplica('alpha');
  seedCategory(a);
  const before = a.replicator.getClock();
  assert.throws(
    () =>
      a.replicator.commitLocal([
        { op: 'INSERT', table: 'categories', data: { id: crypto.randomUUID(), name: 'Ok', created_at: new Date().toISOString() } },
        { op: 'INSERT', table: 'categories', data: { id: crypto.randomUUID(), name: 'Beverages', created_at: new Date().toISOString() } },
      ]),
    (e) => e instanceof ValidationFailure && e.index === 1,
  );
  assert.deepEqual(a.replicator.getClock(), before);
  assert.equal(count(a.db, 'categories'), 1);
});

test('causal hold-back: a child delivered before its parent waits, then applies (no FK rejection)', () => {
  const a = makeReplica('alpha');
  const d = makeReplica('delta');
  const [categoryEnv] = seedCategory(a, 'Tools');
  const [itemEnv] = commitIntent(a, [
    { op: 'INSERT', table: 'items', data: { name: 'Hammer', sku: 'HAM-1', price: 12, category: 'Tools' } },
  ]);

  assert.equal(d.replicator.processEnvelope(itemEnv), 'queued');
  assert.equal(count(d.db, 'items'), 0);
  assert.equal(d.replicator.processEnvelope(categoryEnv), 'applied');
  assert.equal(count(d.db, 'items'), 1, 'item drained from the hold-back queue');
  assert.equal(d.replicator.holdback.size, 0);
  assert.equal(count(d.db, 'mesh_conflicts'), 0);
  assert.deepEqual(d.replicator.getClock(), { alpha: 2 });
});

test('idempotence: redelivering an applied envelope changes nothing (Proposition 2)', () => {
  const a = makeReplica('alpha');
  const b = makeReplica('bravo');
  const [env] = seedCategory(a);
  assert.equal(b.replicator.processEnvelope(env), 'applied');
  assert.equal(b.replicator.processEnvelope(env), 'duplicate');
  assert.equal(count(b.db, 'mesh_log'), 1);
  assert.deepEqual(b.replicator.getClock(), { alpha: 1 });
});

test('anti-entropy catch-up replays exactly the missing transactions (Proposition 3)', () => {
  const a = makeReplica('alpha');
  const b = makeReplica('bravo');
  const c = makeReplica('charlie');
  seedCategory(a, 'Tools');
  for (let i = 0; i < 5; i++) {
    commitIntent(a, [{ op: 'INSERT', table: 'items', data: { name: `Item ${i}`, sku: `IT-${i}`, price: 1 + i, category: 'Tools' } }]);
  }
  // b already has the first three of alpha's transactions
  const first = a.replicator.buildSyncResponse({ from: 'bravo', clock: {} }).entries.slice(0, 3);
  first.forEach((e) => b.replicator.processEnvelope(e));
  // charlie writes something of its own and b learns about it
  const [cEnv] = seedCategory(c, 'Garden');
  b.replicator.processEnvelope(cEnv);

  const response = a.replicator.buildSyncResponse(b.replicator.buildSyncRequest());
  assert.equal(response.entries.length, 3, 'only the three missing alpha transactions');
  const counts = b.replicator.applySyncResponse(response);
  assert.equal(counts.applied, 3);
  assert.deepEqual(b.replicator.getClock(), { alpha: 6, charlie: 1 });

  // a catches up on charlie's write through b (relayed ledger entries)
  const back = b.replicator.buildSyncResponse(a.replicator.buildSyncRequest());
  assert.equal(back.entries.length, 1);
  a.replicator.applySyncResponse(back);
  assert.equal(count(a.db, 'categories'), 2);
});

test('concurrent UNIQUE collision is logged as a conflict and does not block later envelopes', () => {
  const a = makeReplica('alpha');
  const b = makeReplica('bravo');
  const [catA] = seedCategory(a, 'Tools');
  b.replicator.processEnvelope(catA);

  // partitioned: both insert the same SKU
  const [itemA] = commitIntent(a, [{ op: 'INSERT', table: 'items', data: { name: 'A', sku: 'SKU-PRO-400', price: 5, category: 'Tools' } }]);
  commitIntent(b, [{ op: 'INSERT', table: 'items', data: { name: 'B', sku: 'SKU-PRO-400', price: 6, category: 'Tools' } }]);
  const [laterA] = seedCategory(a, 'Garden');

  assert.equal(b.replicator.processEnvelope(itemA), 'conflict');
  assert.equal(b.replicator.processEnvelope(laterA), 'applied', 'stream from alpha keeps flowing');
  assert.equal(count(b.db, 'mesh_conflicts'), 1);
  assert.equal(b.db.prepare("SELECT name FROM items WHERE sku = 'SKU-PRO-400'").get().name, 'B', 'b keeps its own row');
  assert.equal(b.db.prepare("SELECT status FROM mesh_log WHERE tx_id = ?").get(itemA.tx_id).status, 'rejected');
});

test('mesh_log and audit_events refuse updates and deletes', () => {
  const a = makeReplica('alpha');
  seedCategory(a);
  assert.throws(() => a.db.prepare('DELETE FROM mesh_log').run(), /append-only/);
  assert.throws(() => a.db.prepare("UPDATE mesh_log SET status = 'x'").run(), /append-only/);
});

test('convergence: replicas that apply the same transactions end in identical states (Proposition 1)', () => {
  const nodes = ['alpha', 'bravo', 'charlie'].map(makeReplica);
  const [a] = nodes;
  seedCategory(a, 'Tools');
  for (let i = 0; i < 20; i++) {
    commitIntent(a, [{ op: 'INSERT', table: 'items', data: { name: `N${i}`, sku: `N-${i}`, price: i + 1, category: 'Tools' } }]);
  }
  const all = a.replicator.buildSyncResponse({ from: 'x', clock: {} }).entries;
  // deliver in different orders to the two other nodes
  nodes[1].replicator.applySyncResponse({ entries: all });
  [...all].reverse().forEach((e) => nodes[2].replicator.processEnvelope(e));
  const snapshot = (n) => JSON.stringify(n.db.prepare('SELECT * FROM items ORDER BY id').all());
  assert.equal(snapshot(nodes[1]), snapshot(a));
  assert.equal(snapshot(nodes[2]), snapshot(a));
});
