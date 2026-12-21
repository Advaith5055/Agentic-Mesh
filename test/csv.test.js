import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commitIntent, makeReplica, mockClient, testConfig, waitFor } from './helpers.js';
import { startServer } from '../src/server.js';
import { openDatabase } from '../src/db/database.js';
import { MemoryNetwork, MemoryTransport } from '../src/p2p/transport.js';
import { silentLogger } from '../src/logger.js';
import { parseCsv, toCsv, exportTable, planItemImport, CsvError, number } from '../src/db/csv.js';

function shop() {
  const replica = makeReplica('alpha');
  commitIntent(replica, [
    { op: 'INSERT', table: 'categories', data: { name: 'Beverages' } },
    { op: 'INSERT', table: 'suppliers', data: { name: 'Acme, Foods "Ltd"', contact_email: 'orders@acme.example' } },
    { op: 'INSERT', table: 'items', data: { name: 'Green Tea', sku: 'TEA-01', price: 4.5, stock: 10, reorder_level: 4, category: 'Beverages' } },
    { op: 'INSERT', table: 'items', data: { name: 'Oat Milk', sku: 'MLK-01', price: 2.2, stock: 6, category: 'Beverages' } },
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'TEA-01', change: 3, reason: 'sale', note: '=SUM(A1:A9)' } },
  ]);
  return replica;
}

test('CSV text: quotes, commas, line breaks and a BOM survive a round trip; formulas are defused', () => {
  const csv = toCsv(['name', 'note', 'n'], [{ name: 'Acme, Foods "Ltd"', note: 'two\nlines', n: -3 }, { name: '=HYPERLINK("x")', note: null, n: 0 }]);
  assert.equal(csv, 'name,note,n\r\n"Acme, Foods ""Ltd""","two\nlines",-3\r\n"\'=HYPERLINK(""x"")",,0\r\n');
  const rows = parseCsv(`﻿${csv}`);
  assert.deepEqual(rows.map((r) => r.cells), [['name', 'note', 'n'], ['Acme, Foods "Ltd"', 'two\nlines', '-3'], ['\'=HYPERLINK("x")', '', '0']]);
  assert.deepEqual(rows.map((r) => r.line), [1, 2, 4], 'line numbers follow the file, including a break inside quotes');
  assert.deepEqual(parseCsv('sku;price\nA-1;2,50\n\n').map((r) => r.cells), [['sku', 'price'], ['A-1', '2,50']], 'semicolons are detected; blank lines are skipped');
  assert.throws(() => parseCsv('sku,name\nA-1,"never closed'), CsvError);
  // Numbers as spreadsheets in different regions write them.
  assert.deepEqual(['2.50', '2,50', '1,299.50', '1.299,50', '1,299', '€ 4,5', '12'].map(number), [2.5, 2.5, 1299.5, 1299.5, 1299, 4.5, 12]);
  assert.ok(Number.isNaN(number('free')));
});

test('export: readable columns for every table, and the items file imports back with no changes', () => {
  const { db } = shop();
  const items = exportTable(db, 'items');
  assert.equal(items.rows, 2);
  assert.match(items.csv, /^sku,name,category,price,stock,reorder_level,created_at\r\nTEA-01,Green Tea,Beverages,4\.5,7,4,/);
  assert.match(exportTable(db, 'suppliers').csv, /"Acme, Foods ""Ltd""",orders@acme\.example/);
  assert.match(exportTable(db, 'stock_movements').csv, /TEA-01,Green Tea,sale,-3,7,'=SUM\(A1:A9\)/, 'a negative number stays a number; formula text is defused');
  for (const table of ['categories', 'item_suppliers', 'purchase_orders']) assert.ok(exportTable(db, table).csv.includes('\r\n'), table);
  assert.equal(exportTable(db, 'mesh_log'), null, 'only application tables');

  const back = planItemImport(db, items.csv);
  assert.equal(back.ok, true);
  assert.deepEqual([back.rows, back.creates.length, back.updates.length, back.unchanged], [2, 0, 0, 2]);
  assert.deepEqual(back.operations, []);
});

test('import plan: new SKUs are added, existing ones get only their changes, new categories are created first', () => {
  const replica = shop();
  const { db } = replica;
  const plan = planItemImport(db, [
    'SKU,Name,Category,Price,Qty,Reorder at,Colour',
    'tea-01,Green Tea,Beverages,4.75,12,4,green',
    'MLK-01,Oat Milk,Beverages,2.2,6,5,',
    'NUT-01,Salted Peanuts,Snacks,"1,299.50",40,,',
    'CRK-01,Rye Crackers,snacks,3,,,',
  ].join('\n'));
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.ignored, ['Colour']);
  assert.deepEqual(plan.newCategories, ['Snacks']);
  assert.deepEqual(plan.creates.map((c) => [c.sku, c.category, c.price, c.stock]), [['NUT-01', 'Snacks', 1299.5, 40], ['CRK-01', 'Snacks', 3, 0]]);
  assert.deepEqual(plan.updates.map((u) => [u.sku, u.changes]), [
    ['TEA-01', { price: { from: 4.5, to: 4.75 }, stock: { from: 7, to: 12 } }],
  ]);
  assert.equal(plan.unchanged, 1, 'Oat Milk is exactly as it was (its reorder level already was the default 5)');
  assert.deepEqual(plan.operations[0], { op: 'INSERT', table: 'categories', data: { name: 'Snacks' } });

  commitIntent(replica, plan.operations);
  assert.equal(db.prepare("SELECT stock FROM items WHERE sku = 'TEA-01'").get().stock, 12);
  const correction = db.prepare("SELECT change, reason FROM stock_movements m JOIN items i ON i.id = m.item_id WHERE i.sku = 'TEA-01' ORDER BY m.rowid DESC LIMIT 1").get();
  assert.deepEqual(correction, { change: 5, reason: 'correction' }, 'an imported stock change is a correction in the ledger');
  assert.equal(db.prepare("SELECT SUM(change) AS n FROM stock_movements m JOIN items i ON i.id = m.item_id WHERE i.sku = 'NUT-01'").get().n, 40);
});

test('import plan: every problem is reported by line and nothing is planned', () => {
  const { db } = shop();
  const plan = planItemImport(db, [
    'sku,name,category,price,stock',
    ',No Sku,Beverages,1,1',
    'BAD SKU,Spaces,Beverages,1,1',
    'TEA-01,Green Tea,Beverages,free,1',
    'NEW-01,,Beverages,2,1',
    'NEW-02,Half,Beverages,2,1.5',
    'TEA-01,Green Tea,Beverages,5,1',
  ].join('\r\n'));
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.errors.map((e) => [e.line, e.message.slice(0, 34)]), [
    [2, 'This row has no SKU'],
    [3, '"BAD SKU" is not a valid SKU (lett'],
    [4, 'Price "free" must be a number grea'],
    [5, 'NEW-01 is a new item, so it needs '],
    [6, 'Stock "1.5" must be a whole number'],
    [7, 'SKU TEA-01 is already on line 4'],
  ]);
  assert.deepEqual(plan.operations, []);
  assert.throws(() => planItemImport(db, 'name,price\nTea,1'), /one of them must be "sku"/);
  assert.throws(() => planItemImport(db, ''), /empty/);
});

test('REST: export downloads, a dry run changes nothing, the import commits and replicates, a planner is refused', async () => {
  const network = new MemoryNetwork();
  const boot = async (role) => {
    const client = Object.assign(mockClient([]), { listModels: async () => ({ available: true, models: [{ name: 'mock-model' }], error: null }), version: async () => 'mock', host: 'mock://ollama' });
    const running = await startServer(testConfig(`${role}-csv`, role, { API_PORT: '0', HOST: '127.0.0.1', SERVE_DASHBOARDS: 'false' }), {
      transport: new MemoryTransport(network, `peer-${role}`), modelClient: client, logger: silentLogger, db: openDatabase(':memory:'),
    });
    const call = async (method, path, body) => {
      const res = await fetch(`http://127.0.0.1:${running.port}${path}`, { method, headers: { 'content-type': 'application/json', 'x-operator': 'csv-test' }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, headers: res.headers, text, body: res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null };
    };
    return { running, call, node: running.node };
  };
  const planner = await boot('planner');
  const executor = await boot('executor');
  try {
    await waitFor(() => executor.node.presence.online().length === 1, { message: 'peers online' });
    const csv = 'sku,name,category,price,stock\nTEA-01,Green Tea,Beverages,4.5,10\nMLK-01,Oat Milk,Beverages,2.2,6\n';

    const preview = await executor.call('POST', '/api/import/items', { csv });
    assert.equal(preview.status, 200);
    assert.deepEqual([preview.body.ok, preview.body.creates.length, preview.body.operations, preview.body.imported, preview.body.can_import], [true, 2, 3, false, true]);
    assert.equal(executor.node.db.prepare('SELECT COUNT(*) AS n FROM items').get().n, 0, 'a dry run writes nothing');

    const refused = await planner.call('POST', '/api/import/items', { csv, dryRun: false });
    assert.equal(refused.status, 403);
    assert.equal((await planner.call('POST', '/api/import/items', { csv })).body.can_import, false, 'a planner can still preview');

    const done = await executor.call('POST', '/api/import/items', { csv, dryRun: false });
    assert.equal(done.status, 201);
    assert.equal(done.body.imported, true);
    await waitFor(() => planner.node.db.prepare('SELECT COUNT(*) AS n FROM items').get().n === 2, { message: 'import replicated' });
    assert.equal(executor.node.db.prepare("SELECT actor FROM audit_events WHERE action = 'CSV_IMPORT'").get().actor, 'csv-test');

    const bad = await executor.call('POST', '/api/import/items', { csv: 'sku,name,category,price\nNEW-01,,Beverages,2\nTEA-01,Green Tea,Beverages,9\n', dryRun: false });
    assert.equal(bad.status, 422);
    assert.equal(bad.body.error.details[0].line, 2);
    assert.equal(executor.node.db.prepare("SELECT price FROM items WHERE sku = 'TEA-01'").get().price, 4.5, 'one bad line stops the whole file');

    const file = await planner.call('GET', '/api/export/items.csv');
    assert.equal(file.status, 200);
    assert.match(file.headers.get('content-type'), /text\/csv/);
    assert.match(file.headers.get('content-disposition'), /attachment; filename="items-\d{4}-\d\d-\d\d\.csv"/);
    assert.equal(file.headers.get('x-rows'), '2');
    assert.match(file.text, /^sku,name,category,price,stock,reorder_level,created_at\r\nTEA-01,Green Tea,Beverages,4\.5,10,5,/);
    assert.equal((await planner.call('GET', '/api/export/mesh_log.csv')).status, 404);
    assert.equal((await executor.call('POST', '/api/import/items', {})).status, 400);
  } finally {
    await planner.running.stop();
    await executor.running.stop();
  }
});
