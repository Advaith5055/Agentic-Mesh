import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { commitIntent, count, makeNode, makeReplica } from './helpers.js';
import { openDatabase, getMeta } from '../src/db/database.js';
import { resolveIntent } from '../src/db/resolver.js';
import { validateOperation } from '../src/db/validator.js';
import { speculativeValidate } from '../src/agents/speculative.js';
import { assessRisk } from '../src/agents/risk.js';
import { AgentBrain } from '../src/agents/brain.js';
import { SCHEMA_VERSION } from '../src/db/schema.js';
import { planSampleData, SAMPLE_ITEMS } from '../src/demo/sample-data.js';

function stocked(replica = makeReplica('alpha')) {
  commitIntent(replica, [
    { op: 'INSERT', table: 'categories', data: { name: 'Beverages' } },
    { op: 'INSERT', table: 'items', data: { name: 'Green Tea', sku: 'TEA-01', price: 4.5, stock: 10, reorder_level: 4, category: 'Beverages' } },
  ]);
  return replica;
}

const stockOf = (db, sku) => db.prepare('SELECT stock FROM items WHERE sku = ?').get(sku).stock;
const ledgerSum = (db, sku) =>
  db.prepare('SELECT COALESCE(SUM(m.change), 0) AS n FROM stock_movements m JOIN items i ON i.id = m.item_id WHERE i.sku = ?').get(sku).n;

test('a movement resolves to the ledger row plus the stock update, with the direction taken from the reason', () => {
  const { db } = stocked();
  const steps = resolveIntent(db, { op: 'INSERT', table: 'movements', data: { item_sku: 'tea-01', quantity: 3, reason: 'sold' } });
  assert.equal(steps.length, 2);
  const [movement, update] = steps.map((s) => s.op);
  assert.equal(movement.table, 'stock_movements');
  assert.equal(movement.data.reason, 'sale');
  assert.equal(movement.data.change, -3, 'a sale of 3 written as +3 still takes 3 out');
  assert.equal(movement.data.stock_after, 7);
  assert.deepEqual(update.data, { stock: 7 });
  assert.match(steps[0].description, /Record a sale of 3 units out of "Green Tea" \(TEA-01\), stock → 7/);

  assert.throws(
    () => resolveIntent(db, { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: 11, reason: 'waste' } }),
    /Not enough stock: "Green Tea" \(TEA-01\) has 10/,
  );
  assert.throws(
    () => resolveIntent(db, { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: 2, reason: 'gift' } }),
    /Unknown movement reason "gift"/,
  );
  assert.throws(() => resolveIntent(db, { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'NOPE', change: 2 } }), /does not exist/);
});

test('every stock change lands in the ledger, so an item\'s movements add up to its stock', () => {
  const replica = stocked();
  const { db } = replica;
  assert.equal(ledgerSum(db, 'TEA-01'), 10, 'opening stock is recorded');
  commitIntent(replica, [
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: 24, reason: 'delivery', note: 'Weekly order' } },
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: 5, reason: 'sale' } },
    { op: 'UPDATE', table: 'items', where: { sku: 'TEA-01' }, data: { stock: 20 } },
    { op: 'UPDATE', table: 'items', where: { sku: 'TEA-01' }, data: { price: 4.75 } },
  ]);
  assert.equal(stockOf(db, 'TEA-01'), 20);
  assert.equal(ledgerSum(db, 'TEA-01'), 20);
  const reasons = db.prepare('SELECT reason, change, stock_after FROM stock_movements ORDER BY rowid').all();
  assert.deepEqual(reasons, [
    { reason: 'correction', change: 10, stock_after: 10 },
    { reason: 'delivery', change: 24, stock_after: 34 },
    { reason: 'sale', change: -5, stock_after: 29 },
    { reason: 'correction', change: -9, stock_after: 20 },
  ]);
  assert.equal(count(db, 'stock_movements'), 4, 'a price change records no movement');
});

test('the validator guards the ledger: direction, zero changes, reasons, and no edits', () => {
  const { db } = stocked();
  const itemId = db.prepare('SELECT id FROM items').get().id;
  const base = { id: '7b0c1a52-3f43-4d2e-9a64-0d1c2b3a4f50', item_id: itemId, change: -2, reason: 'sale', stock_after: 8, occurred_at: new Date().toISOString(), created_at: new Date().toISOString() };
  const insert = (data) => validateOperation(db, { op: 'INSERT', table: 'stock_movements', data: { ...base, ...data } });
  assert.equal(insert({}).ok, true);
  assert.match(insert({ change: 2 }).errors[0].message, /A sale must take stock out/);
  assert.match(insert({ change: 0, reason: 'correction' }).errors[0].message, /cannot be 0/);
  assert.equal(insert({ reason: 'gift' }).errors[0].code, 'ENUM');
  assert.equal(insert({ stock_after: -1 }).errors[0].code, 'RANGE');
  assert.equal(validateOperation(db, { op: 'UPDATE', table: 'stock_movements', key: { id: base.id }, data: { change: -1 } }).errors[0].code, 'OPERATION_NOT_ALLOWED');
  assert.equal(validateOperation(db, { op: 'DELETE', table: 'stock_movements', key: { id: base.id } }).errors[0].code, 'OPERATION_NOT_ALLOWED');
});

test('movements replicate with the stock, and deleting an item removes its movements on every replica', () => {
  const a = stocked(makeReplica('alpha'));
  const b = makeReplica('beta');
  const ship = (envelopes) => envelopes.forEach((e) => assert.equal(b.replicator.processEnvelope(e), 'applied'));
  // Replay alpha's ledger on beta in order.
  const { entries } = a.replicator.buildSyncResponse({ from: 'beta', clock: {} });
  ship(entries);
  ship(commitIntent(a, [{ op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: 4, reason: 'sale' } }]));
  assert.equal(stockOf(b.db, 'TEA-01'), 6);
  assert.deepEqual(
    b.db.prepare('SELECT * FROM stock_movements ORDER BY rowid').all(),
    a.db.prepare('SELECT * FROM stock_movements ORDER BY rowid').all(),
  );
  ship(commitIntent(a, [{ op: 'DELETE', table: 'items', where: { sku: 'TEA-01' } }]));
  assert.equal(count(b.db, 'stock_movements'), 0);
});

test('risk counts a movement and its stock update once; bulk stock edits still count as edits', () => {
  const { db } = stocked();
  const plan = speculativeValidate(db, [
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: 3, reason: 'sale' } },
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: 12, reason: 'delivery' } },
  ]);
  assert.equal(plan.ok, true);
  assert.equal(plan.steps.length, 4);
  assert.deepEqual(assessRisk(plan.steps), { level: 'low', reasons: ['Records 2 stock movements; nothing is deleted'] });

  const zero = speculativeValidate(db, [{ op: 'UPDATE', table: 'items', where: { sku: 'TEA-01' }, data: { stock: 0 } }]);
  const risk = assessRisk(zero.steps);
  assert.equal(risk.level, 'medium');
  assert.ok(risk.reasons.includes('Sets stock to zero'));
});

test('the planner drops stock movements the request never asked for', async () => {
  const node = makeNode({
    modelReplies: [{
      summary: 'x',
      operations: [
        { op: 'INSERT', table: 'items', data: { name: 'Black Coffee', sku: 'COF-01', price: 3, stock: 20, category: 'Beverages' } },
        { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'COF-01', change: 20, reason: 'delivery' } },
      ],
    }],
  });
  stocked(node);
  const plan = await node.planner.plan('Add Black Coffee COF-01 at 3 with 20 in stock to Beverages');
  assert.deepEqual(plan.steps.map((s) => s.op.table), ['items', 'stock_movements']);
  assert.equal(plan.steps[1].op.data.note, 'Opening stock', 'only the opening stock is recorded, not a second delivery');
  assert.ok(node.activity.list().some((e) => /Removed 1 stock movement/.test(e.message)));
});

test('agents judge low stock by each item\'s own reorder level and know the week\'s sales', () => {
  const replica = stocked();
  commitIntent(replica, [{ op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: 6, reason: 'sale' } }]);
  const brain = new AgentBrain({ db: replica.db, nodeId: 'alpha', role: 'peer' });
  const facts = brain.factCheck('Is green tea running out?');
  assert.match(facts.plain[0], /has 4 in stock at 4.5, which is low \(reorder level 4\); 6 sold in the last 7 days/);
  assert.match(brain.inventoryOverview().lines.join(' '), /Green Tea has 4, reorder at 4/);
});

test('a version 2 database gains reorder levels and the movement table without losing rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-migrate-'));
  const file = path.join(dir, 'node.db');
  try {
    const old = new Database(file);
    old.exec(`CREATE TABLE node_meta (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO node_meta VALUES ('schema_version', '2');
      CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT, created_at TEXT NOT NULL);
      CREATE TABLE items (id TEXT PRIMARY KEY, category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE RESTRICT, name TEXT NOT NULL,
        sku TEXT NOT NULL UNIQUE, price REAL NOT NULL CHECK (price > 0), stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0), created_at TEXT NOT NULL);
      INSERT INTO categories VALUES ('c1', 'Bakery', NULL, '2026-01-01T00:00:00.000Z');
      INSERT INTO items VALUES ('i1', 'c1', 'Sourdough', 'BRD-01', 3.5, 9, '2026-01-01T00:00:00.000Z');`);
    old.close();
    const db = openDatabase(file);
    assert.equal(getMeta(db, 'schema_version'), String(SCHEMA_VERSION));
    assert.deepEqual(db.prepare('SELECT sku, stock, reorder_level FROM items').get(), { sku: 'BRD-01', stock: 9, reorder_level: 5 });
    assert.equal(count(db, 'stock_movements'), 0);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the sample week loads through the normal path, matches its simulation, and seeding twice adds nothing', () => {
  const replica = makeReplica('executor');
  stocked(replica); // an existing Beverages category and an unrelated item stay as they are
  const now = new Date('2026-12-19T12:00:00Z');
  const existing = () => ({
    categories: replica.db.prepare('SELECT name FROM categories').all().map((r) => r.name),
    suppliers: replica.db.prepare('SELECT name FROM suppliers').all().map((r) => r.name),
    itemNames: replica.db.prepare('SELECT name FROM items').all().map((r) => r.name),
    skus: replica.db.prepare('SELECT sku FROM items').all().map((r) => r.sku),
  });
  const plan = planSampleData(existing(), { now });
  assert.equal(plan.counts.categories, 5, 'Beverages already exists');
  assert.equal(plan.counts.items, SAMPLE_ITEMS.length);
  for (const stage of plan.stages) commitIntent(replica, stage.operations);

  for (const item of SAMPLE_ITEMS) {
    assert.equal(stockOf(replica.db, item.sku), plan.expectedStock[item.sku], item.sku);
    assert.equal(ledgerSum(replica.db, item.sku), plan.expectedStock[item.sku], `${item.sku} ledger adds up`);
  }
  // Only the sample's own movements: the item that was already there was stocked at the real time of this run.
  const future = replica.db
    .prepare("SELECT COUNT(*) AS n FROM stock_movements m JOIN items i ON i.id = m.item_id WHERE i.sku <> 'TEA-01' AND m.occurred_at > ?")
    .get(now.toISOString()).n;
  assert.equal(future, 0, 'no movement is dated in the future');
  assert.ok(replica.db.prepare('SELECT COUNT(*) AS n FROM items WHERE stock <= reorder_level').get().n >= 3, 'some items are low');
  assert.ok(replica.db.prepare("SELECT COUNT(*) AS n FROM suppliers WHERE contact_email NOT LIKE '%.example'").get().n === 0);

  const again = planSampleData(existing(), { now });
  assert.deepEqual(again.counts, { categories: 0, suppliers: 0, items: 0, movements: 0 });
});

test('the planner fixes a movement\'s reason or item only when the request leaves no doubt (real model mistakes)', async () => {
  // Both replies are real qwen2.5-coder:1.5b output for these requests.
  const node = makeNode({
    modelReplies: [
      { summary: 'x', operations: [
        { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: -4, reason: 'sale' } },
        { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'OJ-01', change: 12, reason: 'delivery' } },
      ] },
      { summary: 'y', operations: [
        { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: -24, reason: 'delivery' } },
      ] },
    ],
  });
  stocked(node);
  commitIntent(node, [{ op: 'INSERT', table: 'items', data: { name: 'Orange Juice 1L', sku: 'OJ-01', price: 2.6, stock: 30, category: 'Beverages' } }]);

  const sales = await node.planner.plan('We sold 4 green tea and 12 orange juice today');
  const moves = sales.steps.filter((s) => s.op.table === 'stock_movements').map((s) => [s.op.data.reason, s.op.data.change]);
  assert.deepEqual(moves, [['sale', -4], ['sale', -12]], 'the "delivery" became a sale');
  assert.ok(node.activity.list().some((e) => /only describes sales/.test(e.message)));

  const delivery = await node.planner.plan('24 bottles of orange juice arrived');
  const move = delivery.steps[0].op;
  assert.equal(move.data.item_id, node.db.prepare("SELECT id FROM items WHERE sku = 'OJ-01'").get().id, 'moved to the item the request names');
  assert.equal(move.data.change, 24);
  assert.ok(node.activity.list().some((e) => /does not mention; used Orange Juice 1L \(OJ-01\)/.test(e.message)));
});

test('the reviewing agent checks a movement\'s item and direction against the request', () => {
  const replica = stocked();
  commitIntent(replica, [{ op: 'INSERT', table: 'items', data: { name: 'Butter Croissant', sku: 'BAK-202', price: 1.9, stock: 40, category: 'Beverages' } }]);
  const brain = new AgentBrain({ db: replica.db, nodeId: 'beta', role: 'executor' });
  const plan = speculativeValidate(replica.db, [
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: 4, reason: 'sale' } },
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'BAK-202', change: 12, reason: 'delivery' } },
  ]);
  const wrong = brain.scopeCheck(plan.steps, 'We sold 4 green tea and 12 butter croissants');
  assert.deepEqual(wrong.issues.map((i) => i.code), ['scope_reason']);
  assert.match(wrong.issues[0].text, /Step 3 records a delivery, but the request describes a sale/);

  const right = speculativeValidate(replica.db, [
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: 4, reason: 'sale' } },
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'BAK-202', change: 12, reason: 'sale' } },
  ]);
  assert.equal(brain.scopeCheck(right.steps, 'We sold 4 green tea and 12 butter croissants').ok, true);
  const elsewhere = brain.scopeCheck(right.steps, 'We sold 4 green tea');
  assert.match(elsewhere.lines.join(' '), /records a movement for Butter Croissant, which the request does not mention/);
});
