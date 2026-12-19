import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../src/db/database.js';
import { validateOperation } from '../src/db/validator.js';
import { applyOperation } from '../src/db/sql.js';
import { resolveIntent, ResolveError } from '../src/db/resolver.js';

const now = new Date().toISOString();

function setup() {
  const db = openDatabase(':memory:');
  const categoryId = randomUUID();
  applyOperation(db, { op: 'INSERT', table: 'categories', data: { id: categoryId, name: 'Beverages', created_at: now } });
  const itemId = randomUUID();
  applyOperation(db, {
    op: 'INSERT',
    table: 'items',
    data: { id: itemId, category_id: categoryId, name: 'Green Tea', sku: 'TEA-01', price: 4.5, stock: 10, created_at: now },
  });
  return { db, categoryId, itemId };
}

const codes = (result) => result.errors.map((e) => e.code);

test('accepts a complete, valid insert', () => {
  const { db, categoryId } = setup();
  const result = validateOperation(db, {
    op: 'INSERT',
    table: 'items',
    data: { id: randomUUID(), category_id: categoryId, name: 'Coffee', sku: 'COF-01', price: 7, stock: 3, created_at: now },
  });
  assert.deepEqual(result, { ok: true, errors: [] });
});

test('rejects unknown tables, columns and operations', () => {
  const { db } = setup();
  assert.deepEqual(codes(validateOperation(db, { op: 'INSERT', table: 'users', data: {} })), ['UNKNOWN_TABLE']);
  assert.deepEqual(codes(validateOperation(db, { op: 'DROP', table: 'items' })), ['OPERATION_NOT_ALLOWED']);
  const r = validateOperation(db, {
    op: 'INSERT',
    table: 'categories',
    data: { id: randomUUID(), name: 'X', created_at: now, owner: 'me' },
  });
  assert.ok(codes(r).includes('UNKNOWN_COLUMN'));
});

test('enforces domain checks: positive price, whole stock, SKU format', () => {
  const { db, categoryId } = setup();
  const base = { id: randomUUID(), category_id: categoryId, name: 'Bad', sku: 'BAD-1', price: 1, stock: 1, created_at: now };
  assert.ok(codes(validateOperation(db, { op: 'INSERT', table: 'items', data: { ...base, price: -2 } })).includes('RANGE'));
  assert.ok(codes(validateOperation(db, { op: 'INSERT', table: 'items', data: { ...base, price: 0 } })).includes('RANGE'));
  assert.ok(codes(validateOperation(db, { op: 'INSERT', table: 'items', data: { ...base, stock: 1.5 } })).includes('TYPE'));
  assert.ok(codes(validateOperation(db, { op: 'INSERT', table: 'items', data: { ...base, sku: 'has space' } })).includes('PATTERN'));
  assert.ok(codes(validateOperation(db, { op: 'INSERT', table: 'items', data: { ...base, price: '5' } })).includes('TYPE'));
});

test('enforces required columns, foreign keys and uniqueness', () => {
  const { db } = setup();
  const missing = validateOperation(db, { op: 'INSERT', table: 'items', data: { id: randomUUID(), created_at: now } });
  assert.ok(codes(missing).includes('REQUIRED'));

  const orphan = validateOperation(db, {
    op: 'INSERT',
    table: 'items',
    data: { id: randomUUID(), category_id: randomUUID(), name: 'Orphan', sku: 'ORP-1', price: 1, created_at: now },
  });
  assert.deepEqual(codes(orphan), ['FOREIGN_KEY']);

  const dup = validateOperation(db, {
    op: 'INSERT',
    table: 'categories',
    data: { id: randomUUID(), name: 'Beverages', created_at: now },
  });
  assert.deepEqual(codes(dup), ['UNIQUE']);
});

test('update checks the key, read-only columns and uniqueness against other rows only', () => {
  const { db, itemId } = setup();
  assert.equal(validateOperation(db, { op: 'UPDATE', table: 'items', key: { id: itemId }, data: { sku: 'TEA-01' } }).ok, true);
  assert.deepEqual(
    codes(validateOperation(db, { op: 'UPDATE', table: 'items', key: { id: itemId }, data: { created_at: now } })),
    ['READ_ONLY'],
  );
  assert.deepEqual(
    codes(validateOperation(db, { op: 'UPDATE', table: 'items', key: { id: randomUUID() }, data: { price: 2 } })),
    ['NOT_FOUND'],
  );
});

test('delete of a category that items still use is restricted', () => {
  const { db, categoryId } = setup();
  assert.deepEqual(codes(validateOperation(db, { op: 'DELETE', table: 'categories', key: { id: categoryId } })), ['RESTRICT']);
});

test('resolver maps names to ids and expands relative updates into literal values', () => {
  const { db, itemId } = setup();
  const [insert] = resolveIntent(db, {
    op: 'insert',
    table: 'item',
    data: { name: 'Chai', sku: 'CHAI-1', price: '3.20', category: 'beverages' },
  });
  assert.equal(insert.op.table, 'items');
  assert.equal(insert.op.data.price, 3.2);
  assert.equal(insert.op.data.stock, 0);
  assert.ok(insert.op.data.id && insert.op.data.created_at && insert.op.data.category_id);

  const [update] = resolveIntent(db, { op: 'UPDATE', table: 'items', where: { sku: 'tea-01' }, data: { price: { $mul: 1.1 } } });
  assert.deepEqual(update.op, { op: 'UPDATE', table: 'items', key: { id: itemId }, data: { price: 4.95 } });
  assert.deepEqual(update.before, { price: 4.5 });
  assert.match(update.description, /price 4\.50 → 4\.95/);
});

test('resolver refuses unknown references and unsafe selectors', () => {
  const { db } = setup();
  assert.throws(
    () => resolveIntent(db, { op: 'INSERT', table: 'items', data: { name: 'X', sku: 'X1', price: 1, category: 'Nope' } }),
    (e) => e instanceof ResolveError && e.code === 'FOREIGN_KEY',
  );
  assert.throws(
    () => resolveIntent(db, { op: 'DELETE', table: 'items', where: { price: 4.5 } }),
    (e) => e instanceof ResolveError && e.code === 'UNKNOWN_COLUMN',
  );
  assert.throws(() => resolveIntent(db, { op: 'DELETE', table: 'items' }), (e) => e.code === 'KEY');
  assert.throws(() => resolveIntent(db, { op: 'DROP', table: 'items' }), (e) => e.code === 'OPERATION_NOT_ALLOWED');
});

test('validation of a typical insert stays well under a millisecond', () => {
  const { db, categoryId } = setup();
  const op = {
    op: 'INSERT',
    table: 'items',
    data: { id: randomUUID(), category_id: categoryId, name: 'Fast', sku: 'FAST-1', price: 1, stock: 0, created_at: now },
  };
  for (let i = 0; i < 200; i++) validateOperation(db, op); // warm up statement cache / JIT
  const start = process.hrtime.bigint();
  const runs = 1000;
  for (let i = 0; i < runs; i++) validateOperation(db, op);
  const meanMs = Number(process.hrtime.bigint() - start) / 1e6 / runs;
  assert.ok(meanMs < 1, `mean validation time ${meanMs.toFixed(3)} ms`);
});
