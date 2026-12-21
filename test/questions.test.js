import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commitIntent, count, makeNode, waitFor } from './helpers.js';
import { answerQuestion, isQuestionOnly } from '../src/agents/questions.js';

function seed(node) {
  commitIntent({ db: node.db, replicator: node.replicator }, [
    { op: 'INSERT', table: 'categories', data: { name: 'Beverages' } },
    { op: 'INSERT', table: 'categories', data: { name: 'Bakery' } },
    { op: 'INSERT', table: 'categories', data: { name: 'Frozen' } },
    { op: 'INSERT', table: 'suppliers', data: { name: 'Harbour Wholesale' } },
    { op: 'INSERT', table: 'items', data: { name: 'Green Tea', sku: 'TEA-01', price: 4.5, stock: 3, reorder_level: 5, category: 'Beverages' } },
    { op: 'INSERT', table: 'items', data: { name: 'Oat Milk', sku: 'MLK-01', price: 2.2, stock: 20, reorder_level: 5, category: 'Beverages' } },
    { op: 'INSERT', table: 'items', data: { name: 'Butter Croissant', sku: 'BAK-01', price: 1.9, stock: 12, reorder_level: 4, category: 'Bakery' } },
    { op: 'INSERT', table: 'item_suppliers', data: { item_sku: 'MLK-01', supplier: 'Harbour Wholesale' } },
    { op: 'INSERT', table: 'stock_movements', data: { item_sku: 'BAK-01', change: -2, reason: 'sale' } },
    { op: 'INSERT', table: 'purchase_orders', data: { item_sku: 'TEA-01', quantity: 10 } },
  ]);
}

test('questions are told apart from requests for a change', () => {
  const questions = [
    'How many items are in each category?',
    'What is low on stock?',
    'Which items should we order?',
    'What is on order?',
    'What did we sell today?',
    'Who supplies Oat Milk?',
    'What is the reorder level of Green Tea?',
    'Is anything running low?',
    'Which category has the most stock value?',
    'show me the low stock items',
  ];
  const changes = [
    'We sold 3 Butter Croissant',
    'Add a Frozen category with Vanilla Ice Cream (SKU FRZ-01) at 4.50, 20 in stock',
    'Can you add a category called Frozen?',
    'What if we set the price of Green Tea to 5?',
    'Could we lower the price of Oat Milk?',
    'Delete the item Green Tea?',
    'Do a stocktake of tea: 12',
    'Order 24 Oat Milk',
    'Reorder everything that is low on stock',
    'Make all Bakery items 10% more expensive',
    'Is it ok to remove Oat Milk?',
    'How about adding a Frozen category?',
  ];
  for (const q of questions) assert.equal(isQuestionOnly(q), true, q);
  for (const c of changes) assert.equal(isQuestionOnly(c), false, c);
});

test('common questions are answered from the data, with exact numbers and no model', async () => {
  const node = makeNode();
  seed(node);
  const ask = (q) => answerQuestion(node.db, q);

  const perCategory = ask('How many items are in each category?');
  assert.equal(perCategory.template, 'answer-items-per-category');
  assert.deepEqual(perCategory.operations, []);
  assert.equal(perCategory.summary, '3 items in 3 categories: Beverages 2, Bakery 1 and Frozen 0.');

  assert.match(ask('What is low on stock?').summary, /^1 item is at or below the reorder level: Green Tea \(TEA-01\) 3 of 5, 10 on order\. 1 of them has enough on order\.$/);
  assert.match(ask('What is on order?').summary, /^1 order is open: 10 Green Tea \(TEA-01\)/);
  assert.equal(ask('How many items are there?').summary, 'There are 3 items in 3 categories, with 33 units in stock.');
  assert.equal(ask('What did we sell today?').summary, '2 units of 1 item were sold today: 2 Butter Croissant.');
  assert.equal(ask('Who supplies Oat Milk?').summary, 'Oat Milk (MLK-01) comes from Harbour Wholesale.');
  assert.equal(ask('What is the price of croissant?').summary, 'Butter Croissant (BAK-01) costs 1.90.');
  assert.match(ask('How many Green Tea do we have?').summary, /^Green Tea \(TEA-01\): 3 units in stock, at or below its reorder level of 5, with 10 on order\.$/);

  // Not one of the known forms, or an item that is not there: left to the model.
  assert.equal(ask('Which category has the most stock value?'), null);
  assert.equal(ask('What is the price of Vanilla Ice Cream?'), null);
  // A change is never answered as a question.
  assert.equal(ask('We sold 3 Butter Croissant'), null);

  // Through the planner and the workflow: answered, completed, nothing written, no model call.
  const before = count(node.db, 'mesh_log');
  const task = node.tasks.createTask({ prompt: 'How many items are in each category?' });
  await waitFor(() => node.tasks.get(task.id).status !== 'QUEUED', { message: 'planning' });
  const done = node.tasks.get(task.id);
  assert.equal(done.status, 'COMPLETED');
  assert.equal(done.plan_source, 'template');
  assert.deepEqual(done.result, { readOnly: true, summary: perCategory.summary });
  assert.equal(node.client.calls.length, 0);
  assert.equal(count(node.db, 'mesh_log'), before);
  assert.ok(node.activity.list().some((e) => e.message.startsWith('Answered from this node')));
});

test('a question the model turns into changes writes nothing (the failure seen on the live mesh)', async () => {
  // The model's real reply to "How many items are in each category?" on the sample data,
  // shortened: it re-inserted the existing categories with a column that does not exist.
  const reply = {
    summary: 'Count the number of items in each category.',
    operations: [
      { op: 'INSERT', table: 'categories', data: { name: 'Bakery', description: 'Bakery', reason: 'delivery' } },
      { op: 'INSERT', table: 'categories', data: { name: 'Beverages', description: 'Beverages', reason: 'delivery' } },
    ],
  };
  const node = makeNode({ modelReplies: [reply, reply] });
  seed(node);
  const before = count(node.db, 'mesh_log');

  // A question no template answers goes to the model; its changes are dropped, not repaired.
  const task = node.tasks.createTask({ prompt: 'Which category has the most items in stock?' });
  await waitFor(() => node.tasks.get(task.id).status !== 'QUEUED', { message: 'planning' });
  const done = node.tasks.get(task.id);
  assert.equal(done.status, 'COMPLETED');
  assert.equal(done.steps.length, 0);
  assert.equal(done.result.readOnly, true);
  assert.equal(node.client.calls.length, 1);
  assert.equal(count(node.db, 'mesh_log'), before);
  assert.ok(node.activity.list().some((e) => /only asks a question, so the 2 changes the model proposed were dropped/.test(e.message)));
  assert.ok(!node.activity.list().some((e) => e.type === 'PLAN_REPAIR'));

  // The same model reply for a real request is still validated and refused as before.
  const change = node.tasks.createTask({ prompt: 'Add the categories Bakery and Beverages again' });
  await waitFor(() => node.tasks.get(change.id).status !== 'QUEUED', { message: 'planning' });
  assert.equal(node.tasks.get(change.id).status, 'FAILED');
});

test('a question is cross-checked by the agent on another node, against its own replica', async () => {
  const { startMesh } = await import('./helpers.js');
  // The planner's model is only used for the question no fixed form covers.
  const modelAnswer = { summary: 'Beverages has the most items in stock.', operations: [] };
  const mesh = await startMesh([
    ['planner-1', 'planner', [modelAnswer]],
    ['executor-1', 'executor'],
  ]);
  try {
    const { 'planner-1': planner, 'executor-1': executor } = mesh.nodes;
    executor.submitMutations([
      { op: 'INSERT', table: 'categories', data: { name: 'Beverages' } },
      { op: 'INSERT', table: 'categories', data: { name: 'Bakery' } },
      { op: 'INSERT', table: 'items', data: { name: 'Green Tea', sku: 'TEA-01', price: 4.5, stock: 3, category: 'Beverages' } },
      { op: 'INSERT', table: 'items', data: { name: 'Butter Croissant', sku: 'BAK-01', price: 1.9, stock: 12, category: 'Bakery' } },
    ]);
    await waitFor(() => count(planner.db, 'items') === 2, { message: 'replicated' });

    const answered = async (prompt) => {
      const task = planner.submitTask(prompt);
      await waitFor(() => ['COMPLETED', 'FAILED'].includes(planner.tasks.get(task.id).status), { message: 'answered', timeout: 8000 });
      return planner.tasks.get(task.id);
    };
    const before = count(planner.db, 'mesh_log');

    // Answered from the data on the planner; the executor's agent gets the same from its copy.
    const task = await answered('How many items are in each category?');
    assert.equal(task.status, 'COMPLETED');
    assert.equal(task.result.summary, '2 items in 2 categories: Bakery 1 and Beverages 1.');
    const check = task.result.check;
    assert.equal(check.outcome, 'agreed');
    assert.equal(check.checker, 'executor-1');
    assert.equal(check.same_answer, true);
    assert.equal(check.same_data, true);
    assert.equal(check.fingerprint.hash, check.their_fingerprint.hash);
    assert.ok(check.at);
    const conv = planner.comms.conversation(check.conversation_id);
    assert.equal(conv.conversation.kind, 'answer-check');
    assert.deepEqual(conv.messages.map((m) => [m.from_node, m.act]), [['planner-1', 'question'], ['executor-1', 'agree']]);
    await waitFor(() => executor.comms.getConversation(check.conversation_id)?.status === 'agreed', { message: 'conversation on the executor' });

    // A question only the model can answer: the executor compares the data it was read from.
    const modelTask = await answered('Which category has the most items in stock?');
    assert.equal(modelTask.result.check.outcome, 'agreed');
    assert.equal(modelTask.result.check.same_answer, null);
    assert.equal(modelTask.result.check.same_data, true);
    assert.match(modelTask.result.check.reason, /cannot work this question out without a model/);

    // Nothing was written by any of this.
    assert.equal(count(planner.db, 'mesh_log'), before);

    // When the executor's copy differs (a change made outside the mesh, never replicated), the check says so.
    executor.db.prepare("UPDATE items SET stock = 99 WHERE sku = 'TEA-01'").run();
    const differs = await answered('How many items are there?');
    assert.equal(differs.status, 'COMPLETED');
    assert.equal(differs.result.check.outcome, 'disagreed');
    assert.equal(differs.result.check.same_data, false);
    assert.match(differs.result.check.their_answer, /111 units in stock/);
    assert.ok(planner.activity.list({ taskId: differs.id }).some((e) => /did not get the same answer/.test(e.message)));
  } finally {
    await mesh.stop();
  }
});
