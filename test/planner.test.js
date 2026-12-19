import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commitIntent, count, makeNode } from './helpers.js';
import { matchTemplate } from '../src/agents/templates.js';
import { buildContext } from '../src/agents/prompts.js';
import { ModelError } from '../src/agents/ollama.js';
import { PlanError } from '../src/agents/planner.js';

function seed(node) {
  commitIntent({ db: node.db, replicator: node.replicator }, [
    { op: 'INSERT', table: 'categories', data: { name: 'Beverages' } },
    { op: 'INSERT', table: 'items', data: { name: 'Green Tea', sku: 'TEA-01', price: 4.5, stock: 10, category: 'Beverages' } },
  ]);
}

test('template cache answers routine requests without calling the model', async () => {
  const node = makeNode();
  seed(node);
  const plan = await node.planner.plan('Set the stock of TEA-01 to 25');
  assert.equal(plan.source, 'template');
  assert.equal(node.client.calls.length, 0);
  assert.deepEqual(plan.steps[0].op.data, { stock: 25 });

  const pct = await node.planner.plan('Increase the price of green tea by 10%');
  assert.equal(pct.steps[0].op.data.price, 4.95);
  assert.equal((await node.planner.plan('restock 5 units of TEA-01')).steps[0].op.data.stock, 15);
  assert.equal((await node.planner.plan('add a new category called Snacks')).steps[0].op.table, 'categories');
});

test('templates fall through to the model when the target does not exist', () => {
  const node = makeNode();
  seed(node);
  assert.equal(matchTemplate(node.db, 'Set the price of Coffee to 3'), null);
  assert.equal(matchTemplate(node.db, 'add category Beverages'), null, 'already exists');
  assert.equal(matchTemplate(node.db, 'add supplier Leaf Co and link it to green tea'), null, 'compound request');
  assert.equal(matchTemplate(node.db, 'create category Snacks, Sweets'), null, 'list');
  assert.equal(matchTemplate(node.db, 'add supplier Leaf Co with email hi@leaf.co').operations[0].data.contact_email, 'hi@leaf.co');
});

test('model plans that reference rows created earlier in the same plan validate speculatively', async () => {
  const node = makeNode({
    modelReplies: [{
      summary: 'New supplier linked to tea',
      operations: [
        { op: 'INSERT', table: 'suppliers', data: { name: 'Leaf Co', contact_email: 'hi@leaf.co' } },
        { op: 'INSERT', table: 'item_suppliers', data: { item_sku: 'TEA-01', supplier: 'Leaf Co' } },
      ],
    }],
  });
  seed(node);
  const plan = await node.planner.plan('Add supplier Leaf Co (hi@leaf.co) and link it to green tea');
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.steps[1].op.data.supplier_id, plan.steps[0].op.data.id);
  assert.equal(count(node.db, 'suppliers'), 0, 'savepoint rolled back');
});

test('an invalid model plan gets exactly one repair round', async () => {
  const node = makeNode({
    modelReplies: [
      { summary: 'bad', operations: [{ op: 'INSERT', table: 'items', data: { name: 'Free', sku: 'FREE-1', price: 0, category: 'Beverages' } }] },
      { summary: 'fixed', operations: [{ op: 'INSERT', table: 'items', data: { name: 'Free', sku: 'FREE-1', price: 0.5, category: 'Beverages' } }] },
    ],
  });
  seed(node);
  const plan = await node.planner.plan('add a free sample item');
  assert.equal(plan.summary, 'fixed');
  assert.equal(node.client.calls.length, 2);
  assert.match(node.client.calls[1].messages.at(-1).content, /failed validation/);
  assert.ok(node.activity.list().some((e) => e.type === 'PLAN_REPAIR'));
});

test('planning gives up after the repair round instead of looping', async () => {
  const bad = { summary: 'bad', operations: [{ op: 'DROP', table: 'items' }] };
  const node = makeNode({ modelReplies: [bad, bad, bad] });
  await assert.rejects(() => node.planner.plan('drop everything'), PlanError);
  assert.equal(node.client.calls.length, 2);
});

test('model errors become clear planning failures', async () => {
  const node = makeNode({ modelReplies: [new ModelError('MODEL_UNAVAILABLE', 'Ollama is not running at http://127.0.0.1:11434.')] });
  const task = node.tasks.createTask({ prompt: 'summarise the stock situation for me' });
  await new Promise((r) => setTimeout(r, 50));
  const failed = node.tasks.get(task.id);
  assert.equal(failed.status, 'FAILED');
  assert.match(failed.error, /Ollama is not running/);
});

test('context stays small: large inventories send only relevant and recent items', () => {
  const node = makeNode();
  seed(node);
  const intents = [];
  for (let i = 0; i < 120; i++) {
    intents.push({ op: 'INSERT', table: 'items', data: { name: `Widget ${i}`, sku: `W-${i}`, price: 1, category: 'Beverages' } });
  }
  commitIntent({ db: node.db, replicator: node.replicator }, intents);
  const ctx = buildContext(node.db, 'raise the price of green tea');
  assert.ok(ctx.counts.items <= 40);
  assert.match(ctx.text, /TEA-01/);
  assert.match(ctx.text, /showing 40 of 121/);
});
