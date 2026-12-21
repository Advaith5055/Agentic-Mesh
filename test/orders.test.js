import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commitIntent, makeReplica, startMesh, waitFor, mockClient, testConfig } from './helpers.js';
import { startServer } from '../src/server.js';
import { openDatabase } from '../src/db/database.js';
import { MemoryNetwork, MemoryTransport } from '../src/p2p/transport.js';
import { silentLogger } from '../src/logger.js';
import { resolveIntent } from '../src/db/resolver.js';
import { validateOperation } from '../src/db/validator.js';
import { speculativeValidate } from '../src/agents/speculative.js';
import { assessRisk } from '../src/agents/risk.js';
import { matchTemplate } from '../src/agents/templates.js';
import { reorderSuggestions, reorderNeed, REORDER_REQUEST } from '../src/db/reorder.js';
import { inventoryAt } from '../src/db/history.js';
import { createSandbox, waitUntil } from '../src/scenarios/sandbox.js';

const SHOP = [
  { op: 'INSERT', table: 'categories', data: { name: 'Beverages' } },
  { op: 'INSERT', table: 'suppliers', data: { name: 'Acme Foods' } },
  { op: 'INSERT', table: 'suppliers', data: { name: 'Zenith Wholesale' } },
  { op: 'INSERT', table: 'items', data: { name: 'Green Tea', sku: 'TEA-01', price: 4.5, stock: 3, reorder_level: 10, category: 'Beverages' } },
  { op: 'INSERT', table: 'items', data: { name: 'Oat Milk', sku: 'MLK-01', price: 2.2, stock: 0, reorder_level: 6, category: 'Beverages' } },
  { op: 'INSERT', table: 'items', data: { name: 'Black Coffee', sku: 'COF-01', price: 3.2, stock: 40, reorder_level: 8, category: 'Beverages' } },
  { op: 'INSERT', table: 'item_suppliers', data: { item_sku: 'TEA-01', supplier: 'Zenith Wholesale' } },
  { op: 'INSERT', table: 'item_suppliers', data: { item_sku: 'TEA-01', supplier: 'Acme Foods' } },
];

function shop(replica = makeReplica('alpha')) {
  commitIntent(replica, SHOP);
  return replica;
}

const stockOf = (db, sku) => db.prepare('SELECT stock FROM items WHERE sku = ?').get(sku).stock;
const ledgerSum = (db, sku) =>
  db.prepare('SELECT COALESCE(SUM(m.change), 0) AS n FROM stock_movements m JOIN items i ON i.id = m.item_id WHERE i.sku = ?').get(sku).n;
const orders = (db) =>
  db.prepare('SELECT i.sku, o.quantity, o.status, s.name AS supplier, o.closed_at FROM purchase_orders o JOIN items i ON i.id = o.item_id LEFT JOIN suppliers s ON s.id = o.supplier_id ORDER BY i.sku, o.quantity').all();

test('placing an order uses the item\'s own supplier and leaves stock alone; receiving it is a delivery', () => {
  const replica = shop();
  const { db } = replica;
  const placed = resolveIntent(db, { op: 'INSERT', table: 'orders', data: { item: 'Green Tea', quantity: '24' } });
  assert.equal(placed.length, 1);
  assert.match(placed[0].description, /^Order 24 units of "Green Tea" \(TEA-01\) from "Acme Foods"$/, 'the first supplier by name, so every node picks the same one');
  commitIntent(replica, [
    { op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'TEA-01', quantity: 24 } },
    { op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'MLK-01', quantity: 12 } },
  ]);
  assert.equal(stockOf(db, 'TEA-01'), 3, 'an order does not change stock');
  assert.deepEqual(orders(db).map((o) => [o.sku, o.status, o.supplier]), [['MLK-01', 'ordered', null], ['TEA-01', 'ordered', 'Acme Foods']]);

  const received = resolveIntent(db, { op: 'UPDATE', table: 'purchase_orders', where: { item_sku: 'TEA-01', status: 'ordered' }, data: { status: 'arrived' } });
  assert.deepEqual(received.map((s) => `${s.op.op} ${s.op.table}`), ['UPDATE purchase_orders', 'INSERT stock_movements', 'UPDATE items']);
  assert.match(received[0].description, /^Mark the order of 24 units of "Green Tea" \(TEA-01\) from "Acme Foods" as received$/);
  assert.equal(received[1].op.data.reason, 'delivery');
  assert.equal(received[1].op.data.note, 'Purchase order from Acme Foods');
  assert.equal(received[1].op.data.occurred_at, received[0].op.data.closed_at);
  replica.replicator.commitLocal(received.map((s) => s.op));
  assert.equal(stockOf(db, 'TEA-01'), 27);
  assert.equal(ledgerSum(db, 'TEA-01'), 27, 'movements still add up to stock');
});

test('two orders for one item received together stack; a closed order cannot change again', () => {
  const replica = shop();
  const { db } = replica;
  commitIntent(replica, [
    { op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'TEA-01', quantity: 10 } },
    { op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'TEA-01', quantity: 5, supplier: 'Zenith Wholesale' } },
  ]);
  const check = speculativeValidate(db, [{ op: 'UPDATE', table: 'purchase_orders', where: { item_sku: 'TEA-01', status: 'ordered' }, data: { status: 'received' } }]);
  assert.equal(check.ok, true, JSON.stringify(check.errors));
  assert.deepEqual(check.steps.filter((s) => s.op.table === 'stock_movements').map((s) => s.op.data.stock_after).sort((a, b) => a - b).at(-1), 18, '3 + 10 + 5');
  commitIntent(replica, [{ op: 'UPDATE', table: 'purchase_orders', where: { item_sku: 'TEA-01', status: 'ordered' }, data: { status: 'received' } }]);
  assert.equal(stockOf(db, 'TEA-01'), 18);
  assert.equal(ledgerSum(db, 'TEA-01'), 18);

  assert.throws(() => resolveIntent(db, { op: 'UPDATE', table: 'purchase_orders', where: { item_sku: 'TEA-01' }, data: { status: 'cancelled' } }), /was already received/);
  const id = db.prepare('SELECT id FROM purchase_orders LIMIT 1').get().id;
  const late = validateOperation(db, { op: 'UPDATE', table: 'purchase_orders', key: { id }, data: { status: 'cancelled', closed_at: new Date().toISOString() } });
  assert.equal(late.ok, false);
  assert.match(late.errors[0].message, /already received and cannot be changed/, 'every replica refuses it, not only the resolver');

  // Orders are a record.
  assert.throws(() => resolveIntent(db, { op: 'DELETE', table: 'purchase_orders', where: { status: 'received' } }), /DELETE is not allowed on purchase_orders/);
  assert.throws(() => resolveIntent(db, { op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'TEA-01', quantity: 4, status: 'received' } }), /starts as "ordered"/);
  assert.equal(speculativeValidate(db, [{ op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'TEA-01', quantity: 0 } }]).ok, false);
  const supplier = speculativeValidate(db, [{ op: 'DELETE', table: 'suppliers', where: { name: 'Acme Foods' } }]);
  assert.match(supplier.errors[0].message, /purchase_orders row\(s\) still reference/);
  commitIntent(replica, [{ op: 'DELETE', table: 'items', where: { sku: 'TEA-01' } }]);
  assert.equal(orders(db).length, 0, 'deleting an item removes its orders');
});

test('reorder rule: low once stock on order is counted; order up to twice the level or 14 days of sales', () => {
  const replica = shop();
  const { db } = replica;
  assert.deepEqual(reorderNeed({ stock: 3, reorder_level: 10 }), { target: 20, quantity: 17 });
  assert.deepEqual(reorderNeed({ stock: 3, reorder_level: 10 }, { sold: 25 }), { target: 35, quantity: 32 });
  assert.equal(reorderNeed({ stock: 3, reorder_level: 10 }, { onOrderUnits: 8 }), null, '3 + 8 is above the level');
  assert.equal(reorderNeed({ stock: 0, reorder_level: 0 }), null, 'a reorder level of 0 means never reorder');

  assert.deepEqual(reorderSuggestions(db).map((s) => [s.sku, s.quantity, s.supplier]), [['MLK-01', 12, null], ['TEA-01', 17, 'Acme Foods']], 'most urgent first');
  // Green Tea sells: restock it, sell 30 over the last days, and the suggestion follows the sales.
  commitIntent(replica, [
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: 30, reason: 'delivery' } },
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: 30, reason: 'sale' } },
  ]);
  const tea = reorderSuggestions(db).find((s) => s.sku === 'TEA-01');
  assert.equal(tea.quantity, 37, 'up to 10 + 30 sold, minus 3 in stock');
  assert.match(tea.why, /3 in stock against a reorder level of 10; 30 sold in the last 14 days, so order up to 40/);

  commitIntent(replica, [{ op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'TEA-01', quantity: 37 } }]);
  assert.deepEqual(reorderSuggestions(db).map((s) => s.sku), ['MLK-01'], 'an item with enough on order is not suggested again');
  assert.equal(inventoryAt(db).items.find((i) => i.sku === 'TEA-01').on_order, 37);
});

test('templates: reorder what is low, place one order, receive or cancel an open order', () => {
  const replica = shop();
  const { db } = replica;
  for (const wording of [REORDER_REQUEST, 'reorder low stock', 'Draft purchase orders for low stock items', 'Order more of the items that are running low']) {
    const plan = matchTemplate(db, wording);
    assert.equal(plan?.template, 'reorder-low-stock', wording);
    assert.deepEqual(plan.operations.map((o) => [o.table, o.data.item_sku, o.data.quantity, o.data.supplier]), [
      ['purchase_orders', 'MLK-01', 12, undefined],
      ['purchase_orders', 'TEA-01', 17, 'Acme Foods'],
    ]);
  }
  const check = speculativeValidate(db, matchTemplate(db, REORDER_REQUEST).operations);
  assert.equal(check.ok, true);
  assert.deepEqual(assessRisk(check.steps), { level: 'low', reasons: ['Places 2 purchase orders; stock does not change until they arrive'] });

  assert.equal(matchTemplate(db, 'Restock 24 Green Tea').template, 'restock', 'a delivery that already happened is still a movement');
  const one = matchTemplate(db, 'Order 24 units of Green Tea from Zenith Wholesale');
  assert.deepEqual(one.operations, [{ op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'TEA-01', quantity: 24, supplier: 'Zenith Wholesale' } }]);
  assert.equal(matchTemplate(db, 'Order 24 Green Tea from Nobody Ltd'), null, 'an unknown supplier goes to the model');
  assert.equal(matchTemplate(db, 'Receive the order for Green Tea'), null, 'no open order yet');

  commitIntent(replica, one.operations);
  assert.equal(matchTemplate(db, 'The order for Green Tea arrived').operations[0].data.status, 'received');
  assert.equal(matchTemplate(db, 'Cancel the order for TEA-01').operations[0].data.status, 'cancelled');
  commitIntent(replica, matchTemplate(db, 'Receive the order for Green Tea').operations);
  assert.equal(stockOf(db, 'TEA-01'), 27);

  commitIntent(replica, [{ op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'MLK-01', quantity: 12 } }]);
  const none = matchTemplate(db, REORDER_REQUEST);
  assert.deepEqual(none.operations, []);
  assert.match(none.summary, /Nothing needs ordering/);
});

test('the planner\'s agent drafts a reorder; the reviewing agent checks each order on its own copy; the executor writes it', async () => {
  const mesh = await startMesh([['planner-1', 'planner'], ['executor-1', 'executor']]); // no model replies: agents use their rules
  try {
    const { 'planner-1': planner, 'executor-1': executor } = mesh.nodes;
    executor.submitMutations(SHOP);
    await waitFor(() => planner.db.prepare('SELECT COUNT(*) AS n FROM item_suppliers').get().n === 2, { message: 'shop replicated' });

    assert.equal(planner.reorderView().suggestions.length, 2);
    assert.throws(() => executor.draftReorder(), /cannot plan|not allowed|plan/i, 'only a planning node drafts');
    const task = planner.draftReorder();
    assert.equal(task.prompt, REORDER_REQUEST);
    assert.throws(() => planner.draftReorder(), (e) => e.code === 'ALREADY_DRAFTED' && e.taskId === task.id);

    await waitFor(() => planner.tasks.get(task.id).status === 'AWAITING_APPROVAL', { message: 'awaiting approval', timeout: 8000 });
    const planned = planner.tasks.get(task.id);
    assert.equal(planned.plan_source, 'template');
    assert.equal(planned.risk_level, 'low');
    assert.equal(planned.agent_review.outcome, 'agreed', JSON.stringify(planned.agent_review));
    const created = planner.db.prepare("SELECT actor FROM audit_events WHERE action = 'TASK_CREATED' AND task_id = ?").get(task.id);
    assert.equal(created.actor, 'Strategist (agent)');
    assert.equal(planner.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'REORDER_DRAFTED'").get().n, 1);

    planner.tasks.approve(task.id, { actor: 'tester' });
    await waitFor(() => planner.tasks.get(task.id).status === 'COMPLETED', { message: 'executed', timeout: 8000 });
    for (const node of [planner, executor]) {
      await waitFor(() => orders(node.db).length === 2, { message: 'orders replicated' });
      assert.deepEqual(orders(node.db).map((o) => [o.sku, o.quantity, o.status]), [['MLK-01', 12, 'ordered'], ['TEA-01', 17, 'ordered']]);
    }
    assert.throws(() => planner.draftReorder(), (e) => e.code === 'NOTHING_TO_ORDER');

    // The delivery arrives at the executor.
    executor.submitMutations([{ op: 'UPDATE', table: 'purchase_orders', where: { item_sku: 'TEA-01', status: 'ordered' }, data: { status: 'received' } }]);
    await waitFor(() => stockOf(planner.db, 'TEA-01') === 20, { message: 'delivery replicated' });
    assert.equal(ledgerSum(planner.db, 'TEA-01'), 20);
    assert.equal(planner.reorderView().orders.find((o) => o.item_sku === 'TEA-01').status, 'received');
  } finally {
    await mesh.stop();
  }
});

test('scope check: an order for an item that is not low on the reviewer\'s copy is flagged', async () => {
  const mesh = await startMesh([['planner-1', 'planner'], ['executor-1', 'executor']]);
  try {
    const { 'executor-1': executor } = mesh.nodes;
    executor.submitMutations(SHOP);
    const plan = (intents) => speculativeValidate(executor.db, intents).steps;
    const good = executor.brain.scopeCheck(plan([{ op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'TEA-01', quantity: 17 } }]), REORDER_REQUEST);
    assert.equal(good.ok, true, JSON.stringify(good.issues));

    const notLow = executor.brain.scopeCheck(plan([{ op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'COF-01', quantity: 20 } }]), REORDER_REQUEST);
    assert.equal(notLow.ok, false);
    assert.match(notLow.issues[0].text, /orders 20 Black Coffee, but on my copy it has 40 in stock against a reorder level of 8, so it is not low/);

    executor.submitMutations([{ op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'TEA-01', quantity: 17 } }]);
    const covered = executor.brain.scopeCheck(plan([{ op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'TEA-01', quantity: 17 } }]), REORDER_REQUEST);
    assert.match(covered.issues[0].text, /17 are already on order/);

    const unasked = executor.brain.scopeCheck(plan([{ op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'MLK-01', quantity: 12 } }]), 'Set the price of Green Tea to 5');
    assert.ok(unasked.issues.some((x) => /orders Oat Milk, which the request does not mention/.test(x.text)));

    // Receiving a named order: the delivery it implies is part of the same thing.
    const receive = executor.brain.scopeCheck(plan([{ op: 'UPDATE', table: 'purchase_orders', where: { item_sku: 'TEA-01', status: 'ordered' }, data: { status: 'received' } }]), 'Mark the Green Tea order as done');
    assert.equal(receive.ok, true, JSON.stringify(receive.issues));
  } finally {
    await mesh.stop();
  }
});

test('an order received on one node and cancelled on another becomes a conflict a person settles once', async () => {
  const box = await createSandbox([{ id: 'alpha', name: 'Alpha', role: 'peer' }, { id: 'bravo', name: 'Bravo', role: 'peer' }]);
  try {
    const { alpha, bravo } = box.nodes;
    box.commit('alpha', [...SHOP, { op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'TEA-01', quantity: 24 } }]);
    await waitUntil(() => orders(bravo.db).length === 1, { what: 'the order to reach Bravo' });
    box.network.partition([box.peer('alpha')], [box.peer('bravo')]);
    box.commit('alpha', [{ op: 'UPDATE', table: 'purchase_orders', where: { item_sku: 'TEA-01' }, data: { status: 'received' } }]);
    box.commit('bravo', [{ op: 'UPDATE', table: 'purchase_orders', where: { item_sku: 'TEA-01' }, data: { status: 'cancelled' } }]);
    box.network.heal();
    const open = (n) => n.db.prepare('SELECT * FROM mesh_conflicts WHERE resolved = 0').all();
    await waitUntil(() => open(alpha).length === 1 && open(bravo).length === 1, { what: 'both nodes to record the conflict' });
    assert.match(open(bravo)[0].reason, /already cancelled and cannot be changed/);
    assert.deepEqual([orders(alpha.db)[0].status, orders(bravo.db)[0].status], ['received', 'cancelled']);
    assert.equal(stockOf(bravo.db, 'TEA-01'), 27, 'the delivery itself was not refused');

    const detail = alpha.conflictDetail(open(alpha)[0].id);
    assert.deepEqual(detail.choices.map((c) => c.id), ['mine', 'theirs']);
    assert.equal(detail.theirs.row.status, 'cancelled');
    alpha.resolveConflict(open(alpha)[0].id, { choice: 'mine', actor: 'tester' });
    await waitUntil(() => orders(bravo.db)[0].status === 'received' && open(bravo).length === 0, { what: 'the resolution to reach Bravo' });
    assert.deepEqual(orders(alpha.db), orders(bravo.db));
    assert.equal(stockOf(alpha.db, 'TEA-01'), stockOf(bravo.db, 'TEA-01'));
  } finally {
    await box.stop();
  }
});

test('REST: /api/reorders lists what is low and the open orders; the draft is one click', async () => {
  const client = Object.assign(mockClient([]), { listModels: async () => ({ available: true, models: [{ name: 'mock-model' }], error: null }), version: async () => 'mock', host: 'mock://ollama' });
  const running = await startServer(testConfig('peer-api', 'peer', { API_PORT: '0', HOST: '127.0.0.1', SERVE_DASHBOARDS: 'false', AGENT_DIALOGUE: 'false' }), {
    transport: new MemoryTransport(new MemoryNetwork(), 'peer-solo'),
    modelClient: client,
    logger: silentLogger,
    db: openDatabase(':memory:'),
  });
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${running.port}${path}`, { method, headers: { 'content-type': 'application/json', 'x-operator': 'api-test' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  try {
    assert.equal((await call('POST', '/api/reorders/draft')).body.error.code, 'NOTHING_TO_ORDER');
    assert.equal((await call('POST', '/api/mutations', { operations: SHOP })).status, 201);
    const view = (await call('GET', '/api/reorders')).body;
    assert.deepEqual(view.suggestions.map((s) => s.sku), ['MLK-01', 'TEA-01']);
    assert.equal(view.can_draft, true);
    assert.equal(view.automatic, false);

    const drafted = await call('POST', '/api/reorders/draft');
    assert.equal(drafted.status, 201);
    const again = await call('POST', '/api/reorders/draft');
    assert.equal(again.status, 409);
    assert.equal(again.body.error.taskId, drafted.body.task.id);
    await waitFor(async () => (await call('GET', `/api/tasks/${drafted.body.task.id}`)).body.task?.status === 'AWAITING_APPROVAL', { message: 'planned', timeout: 8000 });
    assert.equal((await call('GET', '/api/reorders')).body.pending_task.id, drafted.body.task.id);

    const rows = (await call('GET', '/api/data/purchase_orders')).body;
    assert.equal(rows.total, 0, 'nothing is written before approval');
  } finally {
    await running.stop();
  }
});

test('AUTO_REORDER: the planner\'s agent drafts by itself, once', async () => {
  const mesh = await startMesh([['planner-1', 'planner', [], { AUTO_REORDER: 'true', AUTO_REORDER_INTERVAL_MS: '5000' }], ['executor-1', 'executor']]);
  try {
    const { 'planner-1': planner, 'executor-1': executor } = mesh.nodes;
    assert.equal(planner.reorderView().automatic, true);
    executor.submitMutations(SHOP);
    await waitFor(() => planner.reorderView().suggestions.length === 2, { message: 'shop replicated' });
    // The timer's own interval is too slow for a test: run its check directly, twice.
    planner.draftReorder({ automatic: true });
    assert.throws(() => planner.draftReorder({ automatic: true }), (e) => e.code === 'ALREADY_DRAFTED');
    const drafted = planner.db.prepare("SELECT details FROM audit_events WHERE action = 'REORDER_DRAFTED'").all();
    assert.equal(drafted.length, 1);
    assert.equal(JSON.parse(drafted[0].details).automatic, true);
  } finally {
    await mesh.stop();
  }
});
