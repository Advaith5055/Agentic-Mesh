import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commitIntent, makeReplica } from './helpers.js';
import { inventoryAt, movementDays, rowHistory } from '../src/db/history.js';

const ship = (to, envelopes) => envelopes.map((e) => to.replicator.processEnvelope(e));
const idOf = (db, sku) => db.prepare('SELECT id FROM items WHERE sku = ?').get(sku).id;

test('row history: every version with its origin node, old and new values, and vector clock', () => {
  const alpha = makeReplica('alpha');
  const beta = makeReplica('beta');
  ship(beta, commitIntent(alpha, [
    { op: 'INSERT', table: 'categories', data: { name: 'Bakery' } },
    { op: 'INSERT', table: 'items', data: { name: 'Sourdough', sku: 'BRD-01', price: 3.5, category: 'Bakery' } },
  ]));
  ship(alpha, commitIntent(beta, [{ op: 'UPDATE', table: 'items', where: { sku: 'BRD-01' }, data: { price: 3.9 } }]));

  const history = rowHistory(alpha.db, 'items', idOf(alpha.db, 'BRD-01'), { names: { beta: { name: 'Executor', role: 'executor' } } });
  assert.equal(history.label, 'Sourdough (BRD-01)');
  assert.deepEqual(history.versions.map((v) => [v.version, v.operation, v.origin]), [[1, 'INSERT', 'alpha'], [2, 'UPDATE', 'beta']]);
  const [created, changed] = history.versions;
  assert.ok(created.changes.some((c) => c.column === 'name' && c.from === null && c.to === 'Sourdough'));
  assert.deepEqual(changed.changes, [{ column: 'price', from: 3.5, to: 3.9 }]);
  assert.deepEqual(changed.clock, { alpha: 2, beta: 1 }, 'beta had seen both of alpha\'s changes');
  assert.equal(changed.origin_name, 'Executor');
  assert.equal(created.state.price, 3.5, 'time travel: the row as it was at version 1');
  assert.equal(changed.state.price, 3.9);
  assert.deepEqual(history.current, { ...changed.state, reorder_level: 5 }, 'folding the ledger gives the current row');

  commitIntent(alpha, [{ op: 'INSERT', table: 'stock_movements', data: { item_sku: 'BRD-01', change: 12, reason: 'delivery', note: 'Morning bake' } }]);
  const restocked = rowHistory(alpha.db, 'items', idOf(alpha.db, 'BRD-01')).versions.at(-1);
  assert.deepEqual(restocked.changes, [{ column: 'stock', from: 0, to: 12 }]);
  assert.equal(restocked.movement.reason, 'delivery', 'the stock change is linked to the movement that caused it');
  assert.equal(restocked.movement.note, 'Morning bake');
});

test('row history shows a concurrent insert this node refused, and rows removed with their parent', () => {
  const alpha = makeReplica('alpha');
  const beta = makeReplica('beta');
  const fromAlpha = commitIntent(alpha, [{ op: 'INSERT', table: 'categories', data: { name: 'Tools' } }]);
  const fromBeta = commitIntent(beta, [{ op: 'INSERT', table: 'categories', data: { name: 'Tools' } }]);
  assert.deepEqual(ship(alpha, fromBeta), ['conflict']);
  const refused = rowHistory(alpha.db, 'categories', fromBeta[0].op.data.id);
  assert.equal(refused.current, null);
  assert.equal(refused.versions[0].status, 'rejected');
  assert.match(refused.versions[0].reason, /already used/);
  assert.equal(refused.versions[0].version, null);
  assert.ok(fromAlpha.length === 1);

  commitIntent(alpha, [
    { op: 'INSERT', table: 'items', data: { name: 'Saw', sku: 'SAW-1', price: 8, stock: 3, category: 'Tools' } },
  ]);
  const movementId = alpha.db.prepare('SELECT id FROM stock_movements').get().id;
  commitIntent(alpha, [{ op: 'DELETE', table: 'items', where: { sku: 'SAW-1' } }]);
  const gone = rowHistory(alpha.db, 'stock_movements', movementId);
  assert.equal(gone.removed_with_parent, true);
  assert.throws(() => rowHistory(alpha.db, 'item_suppliers', 'x'), (e) => e.status === 400);
  assert.throws(() => rowHistory(alpha.db, 'nope', 'x'), (e) => e.status === 404);
});

test('inventory at a past time comes from the movement ledger; later items are left out', () => {
  const r = makeReplica('alpha');
  commitIntent(r, [
    { op: 'INSERT', table: 'categories', data: { name: 'Dairy' } },
    { op: 'INSERT', table: 'items', data: { name: 'Milk', sku: 'MLK-1', price: 1.5, reorder_level: 10, category: 'Dairy' } },
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'MLK-1', change: 40, reason: 'delivery', occurred_at: '2026-12-14T07:00:00.000Z' } },
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'MLK-1', change: 32, reason: 'sale', occurred_at: '2026-12-14T19:00:00.000Z' } },
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'MLK-1', change: 30, reason: 'delivery', occurred_at: '2026-12-15T07:00:00.000Z' } },
  ]);
  const at = (iso) => inventoryAt(r.db, iso).items.find((i) => i.sku === 'MLK-1');
  assert.equal(at('2026-12-14T12:00:00.000Z').stock, 40);
  assert.equal(at('2026-12-14T20:00:00.000Z').stock, 8);
  assert.equal(at('2026-12-14T20:00:00.000Z').low, true, 'at or below its reorder level of 10');
  assert.equal(at('2026-12-15T08:00:00.000Z').stock, 38);
  assert.equal(at(null).stock, 38);
  assert.equal(at('2026-12-01T00:00:00.000Z'), undefined, 'created after that time');
  assert.equal(at('2026-12-15T08:00:00.000Z').sold_7d, 32, 'sales in the 7 days before that time');
  assert.equal(at('2026-12-14T12:00:00.000Z').sold_7d, 0, 'the sale came later');
  assert.equal(at('2026-12-22T20:00:00.000Z').sold_7d, 0, 'the sale is more than 7 days back');

  const snapshot = inventoryAt(r.db, '2026-12-14T20:00:00.000Z');
  assert.deepEqual(snapshot.categories.map(({ name, items, units, value, low }) => ({ name, items, units, value, low })), [{ name: 'Dairy', items: 1, units: 8, value: 12, low: 1 }]);
  assert.deepEqual(snapshot.totals, { items: 1, units: 8, value: 12, low: 1, out: 0 });
  assert.throws(() => inventoryAt(r.db, 'yesterday'), (e) => e.status === 400);
});

test('movement days are grouped by the viewer\'s local calendar day', () => {
  const r = makeReplica('alpha');
  commitIntent(r, [
    { op: 'INSERT', table: 'categories', data: { name: 'Dairy' } },
    { op: 'INSERT', table: 'items', data: { name: 'Milk', sku: 'MLK-1', price: 1.5, category: 'Dairy' } },
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'MLK-1', change: 40, reason: 'delivery', occurred_at: '2026-12-17T07:00:00.000Z' } },
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'MLK-1', change: 5, reason: 'sale', occurred_at: '2026-12-17T19:00:00.000Z' } },
  ]);
  const now = new Date('2026-12-19T12:00:00.000Z');
  const utc = movementDays(r.db, { now, days: 3 });
  assert.deepEqual(utc.map((d) => [d.day, d.delivery, d.sale]), [['2026-12-17', 40, 5], ['2026-12-18', 0, 0], ['2026-12-19', 0, 0]]);
  // India is UTC+5:30, so getTimezoneOffset() is -330: the 19:00 UTC sale falls on the 18th there.
  const india = movementDays(r.db, { now, days: 3, tzOffset: -330 });
  assert.deepEqual(india.map((d) => [d.day, d.delivery, d.sale]), [['2026-12-17', 40, 0], ['2026-12-18', 0, 5], ['2026-12-19', 0, 0]]);
});
