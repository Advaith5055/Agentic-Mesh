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
  const restock = await node.planner.plan('restock 5 units of TEA-01');
  assert.deepEqual(restock.steps.map((st) => [st.op.table, st.op.data.reason ?? st.op.data.stock]), [['stock_movements', 'delivery'], ['items', 15]]);
  const sale = await node.planner.plan('sold 3 green tea');
  assert.equal(sale.source, 'template');
  assert.equal(sale.steps[0].op.data.change, -3);
  assert.equal(sale.steps[1].op.data.stock, 7);
  assert.equal((await node.planner.plan('2 TEA-01 were wasted')).steps[0].op.data.reason, 'waste');
  assert.equal((await node.planner.plan('Set the reorder level of TEA-01 to 12')).steps[0].op.data.reorder_level, 12);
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

test('model output is cleaned deterministically: no-op updates, repeats and out-of-scope supplier links are removed', async () => {
  const node = makeNode({
    modelReplies: [{
      summary: 'x',
      operations: [
        { op: 'INSERT', table: 'categories', data: { name: 'Bakery' } },
        { op: 'INSERT', table: 'items', data: { name: 'Loaf', sku: 'BRD-01', price: 3.75, stock: 15, category: 'Bakery' } },
        { op: 'UPDATE', table: 'items', where: { sku: 'TEA-01' } },
        { op: 'UPDATE', table: 'items', where: { category: 'Beverages' }, data: { price: { $mul: 1.1 } } },
        { op: 'UPDATE', table: 'items', where: { category: 'Beverages' }, data: { price: { $mul: 1.1 } } },
        { op: 'INSERT', table: 'item_suppliers', data: { item_sku: 'BRD-01', supplier: 'Acme Foods' } },
      ],
    }],
  });
  seed(node);
  commitIntent({ db: node.db, replicator: node.replicator }, [{ op: 'INSERT', table: 'suppliers', data: { name: 'Acme Foods' } }]);
  const plan = await node.planner.plan('Add a Bakery category with a loaf BRD-01 at 3.75 and make beverages 10% dearer');
  assert.deepEqual(plan.steps.map((s) => `${s.op.op} ${s.op.table}`), ['INSERT categories', 'INSERT items', 'INSERT stock_movements', 'UPDATE items']);
  assert.equal(plan.steps[3].op.data.price, 4.95, 'price raised once, not twice');
  const notes = node.activity.list().filter((e) => e.type === 'AGENT_CHAT_MESSAGE').map((e) => e.message).join(' | ');
  assert.match(notes, /changed nothing/);
  assert.match(notes, /repeated/);
  assert.match(notes, /supplier step/);
  assert.match(notes, /Removed 1 repeated operation /, 'repeat and scope removals are counted separately');
});

test('supplier steps are kept when the request names the supplier', async () => {
  const node = makeNode({
    modelReplies: [{ summary: 'x', operations: [{ op: 'INSERT', table: 'item_suppliers', data: { item_sku: 'TEA-01', supplier: 'Acme Foods' } }] }],
  });
  seed(node);
  commitIntent({ db: node.db, replicator: node.replicator }, [{ op: 'INSERT', table: 'suppliers', data: { name: 'Acme Foods' } }]);
  const plan = await node.planner.plan('Green tea now comes from Acme Foods');
  assert.equal(plan.steps.length, 1);
});

test('a new item with no category joins the one category the same plan adds', async () => {
  // Real qwen2.5-coder:1.5b output on an empty database (seen during the dashboard check).
  const node = makeNode({
    modelReplies: [{
      summary: 'Create Bakery with Sourdough Loaf',
      operations: [
        { op: 'INSERT', table: 'categories', data: { name: 'Bakery' } },
        { op: 'INSERT', table: 'items', data: { name: 'Sourdough Loaf', sku: 'BRD-01', price: 3.75, stock: 15 } },
      ],
    }],
  });
  const plan = await node.planner.plan('Add a Bakery category with Sourdough Loaf (SKU BRD-01) at 3.75, 15 in stock');
  assert.equal(node.client.calls.length, 1, 'no repair round needed');
  assert.equal(plan.steps[1].op.data.category_id, plan.steps[0].op.data.id);
  assert.ok(node.activity.list().some((e) => e.type === 'AGENT_CHAT_MESSAGE' && /category this plan adds/.test(e.message)));
});

test('the missing category is not guessed when the plan adds none or several', async () => {
  const node = makeNode({
    modelReplies: [
      { summary: 'x', operations: [{ op: 'INSERT', table: 'items', data: { name: 'Loaf', sku: 'BRD-01', price: 3.75 } }] },
      { summary: 'y', operations: [{ op: 'INSERT', table: 'items', data: { name: 'Loaf', sku: 'BRD-01', price: 3.75, category: 'Beverages' } }] },
    ],
  });
  seed(node);
  const plan = await node.planner.plan('Add a loaf BRD-01 at 3.75');
  assert.equal(node.client.calls.length, 2, 'went to the repair round');
  const repair = node.client.calls[1].messages.at(-1).content;
  assert.match(repair, /"category": "<category name>"/, 'repair message names the field to fix');
  assert.match(repair, /Do not return an empty operations list/);
  assert.equal(plan.summary, 'y');
});

test('an item looked up by the wrong field is matched only when that is unambiguous', async () => {
  // Real qwen2.5-coder:1.5b output: a SKU placed in "name".
  const node = makeNode({
    modelReplies: [{
      summary: 'x',
      operations: [{ op: 'UPDATE', table: 'items', where: { name: 'TEA-01' }, data: { name: 'Sencha' } }],
    }],
  });
  seed(node);
  const plan = await node.planner.plan('Rename TEA-01 to Sencha');
  assert.equal(node.client.calls.length, 1);
  assert.match(plan.steps[0].description, /TEA-01/);
  assert.ok(node.activity.list().some((e) => /only exists as a SKU/.test(e.message)));

  // A value that is a real item name is never re-pointed at a SKU.
  const other = makeNode({ modelReplies: [{ summary: 'x', operations: [{ op: 'UPDATE', table: 'items', where: { name: 'Green Tea' }, data: { stock: 3 } }] }] });
  seed(other);
  const stockPlan = await other.planner.plan('Set green tea stock to 3');
  assert.deepEqual(stockPlan.steps.map((st) => `${st.op.op} ${st.op.table}`), ['UPDATE items', 'INSERT stock_movements'], 'the edit plus its correction movement');
  assert.ok(!other.activity.list().some((e) => /only exists as/.test(e.message)));
});

test('a repair that only re-sends the fixed step keeps the steps that already passed', async () => {
  // Real behaviour: the model corrected step 2 and silently dropped step 1.
  const node = makeNode({
    modelReplies: [
      {
        summary: 'x',
        operations: [
          { op: 'UPDATE', table: 'items', where: { category: 'Beverages' }, data: { price: { $mul: 1.1 } } },
          { op: 'UPDATE', table: 'items', where: { sku: 'NOPE-1' }, data: { name: 'House Tea' } },
        ],
      },
      { summary: 'y', operations: [{ op: 'UPDATE', table: 'items', where: { sku: 'TEA-01' }, data: { name: 'House Tea' } }] },
    ],
  });
  seed(node);
  const plan = await node.planner.plan('Make beverages 10% dearer and rename the tea to House Tea');
  assert.equal(node.client.calls.length, 2);
  assert.deepEqual(plan.steps.map((s) => Object.keys(s.op.data).filter((k) => k !== 'updated_at')[0]), ['price', 'name']);
  assert.ok(node.activity.list().some((e) => /kept the 1 other step/.test(e.message)));
});

test('risk reasons describe the plan: inserts, a single update, deletes', async () => {
  const { assessRisk } = await import('../src/agents/risk.js');
  const insert = { op: { op: 'INSERT', table: 'categories', data: { name: 'Tea' } } };
  const update = { op: { op: 'UPDATE', table: 'items', key: { id: 'x' }, data: { stock: 40 } }, before: { stock: 3 } };
  const remove = { op: { op: 'DELETE', table: 'items', key: { id: 'y' } } };
  assert.deepEqual(assessRisk([insert]), { level: 'low', reasons: ['Only adds new rows'] });
  assert.deepEqual(assessRisk([update]), { level: 'low', reasons: ['Changes one existing row; nothing is deleted'] });
  assert.equal(assessRisk([remove]).level, 'high');
});
