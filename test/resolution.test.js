import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSandbox, waitUntil } from '../src/scenarios/sandbox.js';
import { resolveIntent } from '../src/db/resolver.js';

const TABLES = ['categories', 'suppliers', 'items', 'item_suppliers', 'stock_movements'];
const dump = (node) => JSON.stringify(TABLES.map((t) => node.db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all()));
const open = (node) => node.db.prepare('SELECT * FROM mesh_conflicts WHERE resolved = 0 ORDER BY detected_at').all();
const names = (node) => node.db.prepare('SELECT name, sku, stock FROM items ORDER BY name').all().map((r) => `${r.name}/${r.sku}/${r.stock}`);
const inSync = (box) => {
  const [a, b] = Object.values(box.nodes);
  const ca = a.replicator.getClock();
  const cb = b.replicator.getClock();
  return JSON.stringify(Object.entries(ca).sort()) === JSON.stringify(Object.entries(cb).sort());
};

/** Two writers, split, both add LAMP-01 (with stock, so each has a movement too), then reconnect. */
async function sameSku() {
  const box = await createSandbox([{ id: 'alpha', name: 'Alpha', role: 'peer' }, { id: 'bravo', name: 'Bravo', role: 'peer' }]);
  const { alpha, bravo } = box.nodes;
  box.commit('alpha', [{ op: 'INSERT', table: 'categories', data: { name: 'Lighting' } }]);
  await waitUntil(() => bravo.db.prepare('SELECT COUNT(*) AS n FROM categories').get().n === 1);
  box.network.partition([box.peer('alpha')], [box.peer('bravo')]);
  box.commit('alpha', [{ op: 'INSERT', table: 'items', data: { name: 'Desk Lamp', sku: 'LAMP-01', price: 24, stock: 5, category: 'Lighting' } }]);
  box.commit('bravo', [
    { op: 'INSERT', table: 'items', data: { name: 'Reading Lamp', sku: 'LAMP-01', price: 19, stock: 8, category: 'Lighting' } },
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'LAMP-01', change: 2, reason: 'sale' } },
  ]);
  box.network.heal();
  await waitUntil(() => open(alpha).length >= 2 && open(bravo).length >= 2 && inSync(box), { what: 'both nodes to record the conflicts' });
  assert.notEqual(dump(alpha), dump(bravo), 'the replicas differ before anyone resolves');
  const itemConflict = (node) => open(node).find((c) => c.table_name === 'items' && c.operation === 'INSERT');
  return { box, alpha, bravo, itemConflict };
}

const settled = (box) => waitUntil(() => inSync(box) && Object.values(box.nodes).every((n) => n.replicator.holdback.size === 0), { what: 'the repairs to replicate' });

test('keep both: one row gets a new SKU, both nodes end with both rows and their movements', async () => {
  const { box, alpha, bravo, itemConflict } = await sameSku();
  try {
    const detail = alpha.conflictDetail(itemConflict(alpha).id);
    assert.equal(detail.theirs.row.name, 'Reading Lamp');
    assert.equal(detail.theirs.row.stock, 6, 'their refused sale is folded into their version');
    assert.equal(detail.mine.row.name, 'Desk Lamp');
    assert.deepEqual(detail.clash, { column: 'sku', value: 'LAMP-01' });
    const both = detail.choices.find((c) => c.id === 'both');
    assert.equal(both.suggestion, 'LAMP-02');

    const result = alpha.resolveConflict(itemConflict(alpha).id, { choice: 'both', rename: { target: 'theirs', value: both.suggestion }, actor: 'tester' });
    assert.equal(result.resolved, true);
    await settled(box);
    assert.deepEqual(names(alpha), ['Desk Lamp/LAMP-01/5', 'Reading Lamp/LAMP-02/6']);
    assert.equal(dump(alpha), dump(bravo), 'identical data on both nodes');
    assert.equal(alpha.db.prepare('SELECT COUNT(*) AS n FROM stock_movements').get().n, 3, 'opening stock x2 and the sale');
    for (const item of alpha.db.prepare('SELECT id, stock FROM items').all()) {
      assert.equal(alpha.db.prepare('SELECT SUM(change) AS n FROM stock_movements WHERE item_id = ?').get(item.id).n, item.stock, 'movements still add up to the stock');
    }
    assert.equal(open(alpha).length, 0, 'conflicts closed on the node that resolved');
    assert.equal(open(bravo).length, 0, 'and on the other node, by the repairs');
    assert.match(alpha.db.prepare('SELECT resolution FROM mesh_conflicts WHERE table_name = ? AND operation = ?').get('items', 'INSERT').resolution, /Kept both rows.*LAMP-02.*tester/);
    assert.ok(alpha.db.prepare("SELECT 1 FROM audit_events WHERE action = 'CONFLICT_RESOLVED' AND actor = 'tester'").get(), 'audited');

    // Ordinary writes keep working on the repaired rows, from either node.
    box.commit('bravo', [{ op: 'INSERT', table: 'stock_movements', data: { item_sku: 'LAMP-01', change: 1, reason: 'sale' } }]);
    await settled(box);
    assert.equal(dump(alpha), dump(bravo));
    assert.equal(open(alpha).length + open(bravo).length, 0);
  } finally {
    await box.stop();
  }
});

test('keep mine / keep theirs: every node ends with the chosen row only', async () => {
  for (const choice of ['mine', 'theirs']) {
    const { box, alpha, bravo, itemConflict } = await sameSku();
    try {
      alpha.resolveConflict(itemConflict(alpha).id, { choice });
      await settled(box);
      assert.deepEqual(names(alpha), [choice === 'mine' ? 'Desk Lamp/LAMP-01/5' : 'Reading Lamp/LAMP-01/6'], choice);
      assert.equal(dump(alpha), dump(bravo), `${choice}: identical data`);
      assert.equal(open(alpha).length + open(bravo).length, 0, `${choice}: no open conflicts`);
      assert.throws(() => alpha.resolveConflict(alpha.db.prepare("SELECT id FROM mesh_conflicts WHERE table_name = 'items'").get().id, { choice }), (e) => e.status === 409);
    } finally {
      await box.stop();
    }
  }
});

test('two people resolve the same conflict in opposite ways at once: the later choice wins everywhere', async () => {
  const { box, alpha, bravo, itemConflict } = await sameSku();
  try {
    box.network.partition([box.peer('alpha')], [box.peer('bravo')]);
    alpha.resolveConflict(itemConflict(alpha).id, { choice: 'mine' }); // Alpha keeps the Desk Lamp
    await new Promise((r) => setTimeout(r, 15));
    bravo.resolveConflict(itemConflict(bravo).id, { choice: 'mine' }); // Bravo, a moment later, keeps the Reading Lamp
    box.network.heal();
    await settled(box);
    assert.equal(dump(alpha), dump(bravo), 'the replicas agree');
    assert.deepEqual(names(alpha), ['Reading Lamp/LAMP-01/6'], 'the later resolution won as a whole');
    assert.ok(alpha.db.prepare("SELECT COUNT(*) AS n FROM mesh_log WHERE status = 'superseded'").get().n + bravo.db.prepare("SELECT COUNT(*) AS n FROM mesh_log WHERE status = 'superseded'").get().n > 0);
  } finally {
    await box.stop();
  }
});

test('a category deleted on one node while the other adds an item to it: keeping the row restores it with the item', async () => {
  const box = await createSandbox([{ id: 'alpha', name: 'Alpha', role: 'peer' }, { id: 'bravo', name: 'Bravo', role: 'peer' }]);
  const { alpha, bravo } = box.nodes;
  try {
    box.commit('alpha', [{ op: 'INSERT', table: 'categories', data: { name: 'Garden' } }]);
    await waitUntil(() => bravo.db.prepare('SELECT COUNT(*) AS n FROM categories').get().n === 1);
    box.network.partition([box.peer('alpha')], [box.peer('bravo')]);
    box.commit('alpha', [{ op: 'DELETE', table: 'categories', where: { name: 'Garden' } }]);
    box.commit('bravo', [{ op: 'INSERT', table: 'items', data: { name: 'Trowel', sku: 'TRW-01', price: 7.5, stock: 4, category: 'Garden' } }]);
    box.network.heal();
    await waitUntil(() => open(alpha).length >= 1 && open(bravo).length === 1 && inSync(box));
    const refusedDelete = open(bravo)[0];
    assert.equal(refusedDelete.operation, 'DELETE');

    // Deleting it on Bravo too is refused while the item is there, with the reason.
    assert.throws(() => bravo.resolveConflict(refusedDelete.id, { choice: 'theirs' }), (e) => e.status === 422 && /still reference/.test(e.message));
    assert.equal(open(bravo).length, 1, 'a refused choice changes nothing');

    bravo.resolveConflict(refusedDelete.id, { choice: 'mine' });
    await settled(box);
    assert.equal(dump(alpha), dump(bravo));
    assert.deepEqual(names(alpha), ['Trowel/TRW-01/4']);
    assert.equal(open(alpha).length + open(bravo).length, 0);
  } finally {
    await box.stop();
  }
});

test('repair operations cannot be requested as ordinary changes, and a planner cannot resolve', async () => {
  const box = await createSandbox([{ id: 'planner', name: 'P', role: 'planner' }, { id: 'executor', name: 'E', role: 'executor' }]);
  try {
    const { planner, executor } = box.nodes;
    box.commit('executor', [{ op: 'INSERT', table: 'categories', data: { name: 'Tools' } }]);
    const id = executor.db.prepare('SELECT id FROM categories').get().id;
    assert.throws(() => resolveIntent(executor.db, { op: 'REMOVE', table: 'categories', key: { id } }));
    assert.throws(() => executor.submitMutations([{ op: 'PUT', table: 'categories', data: { id, name: 'Hacked' } }]), (e) => e.status === 422);
    assert.equal(executor.db.prepare('SELECT name FROM categories').get().name, 'Tools');
    assert.throws(() => planner.resolveConflict('anything', { choice: 'mine' }), (e) => e.status === 403);
  } finally {
    await box.stop();
  }
});
