import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalToken, WorkflowError } from '../src/mesh/workflow.js';
import { RoleError } from '../src/mesh/roles.js';
import { commitIntent, count, seedCategory, waitFor, makeNode, SECRET } from './helpers.js';

async function plannedTask(node, prompt) {
  const task = node.tasks.createTask({ prompt });
  await waitFor(() => !['QUEUED'].includes(node.tasks.get(task.id).status), { message: 'planning' });
  return node.tasks.get(task.id);
}

test('full lifecycle: QUEUED → PLANNED → AWAITING_APPROVAL → APPROVED → EXECUTING → COMPLETED', async () => {
  const node = makeNode({
    modelReplies: [{
      summary: 'Add Tools and a hammer',
      operations: [
        { op: 'INSERT', table: 'categories', data: { name: 'Tools' } },
        { op: 'INSERT', table: 'items', data: { name: 'Hammer', sku: 'HAM-1', price: 12.5, stock: 3, category: 'Tools' } },
      ],
    }],
  });
  const seen = [];
  node.tasks.on('task', (t) => seen.push(t.status));

  const task = await plannedTask(node, 'Add a Tools category with a hammer for 12.50, 3 in stock');
  assert.equal(task.status, 'AWAITING_APPROVAL');
  assert.equal(task.steps.length, 3, 'category, item, and the opening-stock movement');
  assert.equal(task.steps[2].op.table, 'stock_movements');
  assert.equal(task.plan_source, 'model');
  assert.equal(count(node.db, 'items'), 0, 'planning never writes');

  node.tasks.approve(task.id, { actor: 'tester' });
  const done = node.tasks.dispatchExecution(task.id);
  assert.equal(done.status, 'COMPLETED');
  assert.equal(count(node.db, 'items'), 1);
  assert.ok(done.steps.every((s) => s.status === 'applied' && s.tx_id));
  assert.deepEqual(
    [...new Set(seen)],
    ['QUEUED', 'PLANNED', 'AWAITING_APPROVAL', 'APPROVED', 'EXECUTING', 'COMPLETED'],
  );
  assert.equal(node.audit.verify().ok, true);
});

test('approval gate: executing a task that is not APPROVED returns 409', async () => {
  const node = makeNode({ modelReplies: [{ summary: 'x', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'A' } }] }] });
  const task = await plannedTask(node, 'make category A');
  const token = approvalToken(SECRET, task.id, task.plan_hash);
  assert.throws(() => node.tasks.executeTask(task.id, token), (e) => e instanceof WorkflowError && e.status === 409);
  assert.equal(node.tasks.get(task.id).status, 'AWAITING_APPROVAL');
});

test('rejected tasks are terminal: approve and cancel after reject return 409', async () => {
  const node = makeNode({ modelReplies: [{ summary: 'x', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'A' } }] }] });
  const task = await plannedTask(node, 'make category A');
  node.tasks.reject(task.id, { note: 'not now' });
  assert.throws(() => node.tasks.approve(task.id), (e) => e.status === 409);
  assert.throws(() => node.tasks.cancel(task.id), (e) => e.status === 409);
  assert.equal(node.tasks.get(task.id).status, 'REJECTED');
});

test('a forged token or an altered plan is refused with 401', async () => {
  const node = makeNode({ modelReplies: [{ summary: 'x', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'A' } }] }] });
  const task = await plannedTask(node, 'make category A');
  node.tasks.approve(task.id);
  assert.throws(() => node.tasks.executeTask(task.id, 'f'.repeat(64)), (e) => e.status === 401);

  // tamper with the stored plan after approval
  node.db.prepare("UPDATE task_steps SET op = json_set(op, '$.data.name', 'Hacked') WHERE task_id = ?").run(task.id);
  const token = approvalToken(SECRET, task.id, task.plan_hash);
  assert.throws(() => node.tasks.executeTask(task.id, token), (e) => e.status === 401);
  assert.equal(count(node.db, 'categories'), 0);
});

test('role guards: planners cannot execute, executors cannot plan (403 + audit)', async () => {
  const planner = makeNode({ role: 'planner', modelReplies: [{ summary: 'x', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'A' } }] }] });
  const task = await plannedTask(planner, 'make category A');
  planner.tasks.approve(task.id);
  const token = approvalToken(SECRET, task.id, task.plan_hash);
  assert.throws(() => planner.tasks.executeTask(task.id, token), (e) => e instanceof RoleError && e.status === 403);
  assert.equal(count(planner.db, 'categories'), 0);
  assert.ok(planner.audit.list().some((a) => a.action === 'ROLE_VIOLATION'));

  const executor = makeNode({ role: 'executor' });
  assert.throws(() => executor.tasks.createTask({ prompt: 'anything' }), (e) => e.status === 403);
});

test('a planner node hands approved work to an executor over the control channel', async () => {
  const planner = makeNode({ nodeId: 'planner-1', role: 'planner', modelReplies: [{ summary: 'x', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'Remote' } }] }] });
  const executor = makeNode({ nodeId: 'exec-1', role: 'executor' });
  planner.tasks.findExecutor = () => 'exec-1';

  const task = await plannedTask(planner, 'make category Remote');
  planner.tasks.approve(task.id);
  planner.tasks.dispatchExecution(task.id);
  const request = planner.published.find((m) => m.type === 'EXECUTION_REQUEST');
  assert.equal(request.to, 'exec-1');

  executor.tasks.handleExecutionRequest(request);
  const result = executor.tasks.get(task.id);
  assert.equal(result.status, 'COMPLETED');
  assert.equal(count(executor.db, 'categories'), 1);

  // planner's mirror catches up from the executor's snapshot
  planner.tasks.upsertSnapshot(result);
  assert.equal(planner.tasks.get(task.id).status, 'COMPLETED');
});

test('execution re-validates and rolls back every step when one fails', async () => {
  const node = makeNode({
    modelReplies: [{
      summary: 'x',
      operations: [
        { op: 'INSERT', table: 'categories', data: { name: 'Tools' } },
        { op: 'INSERT', table: 'items', data: { name: 'Saw', sku: 'SAW-1', price: 9, category: 'Tools' } },
      ],
    }],
  });
  const task = await plannedTask(node, 'tools and a saw');
  node.tasks.approve(task.id);
  // between approval and execution, another peer created the same category
  seedCategory({ db: node.db, replicator: node.replicator }, 'Tools');
  const result = node.tasks.dispatchExecution(task.id);
  assert.equal(result.status, 'FAILED');
  assert.match(result.error, /already used/);
  assert.equal(count(node.db, 'items'), 0, 'nothing from the failed plan was kept');
  assert.deepEqual(result.steps.map((s) => s.status), ['failed', 'rolled_back']);
});

test('a plan made from out-of-date data is refused at execution instead of overwriting the newer change', async () => {
  const node = makeNode();
  commitIntent({ db: node.db, replicator: node.replicator }, [
    { op: 'INSERT', table: 'categories', data: { name: 'Dairy' } },
    { op: 'INSERT', table: 'items', data: { name: 'Oat Milk', sku: 'OAT-01', price: 2.2, stock: 20, category: 'Dairy' } },
  ]);
  // Planned (by template) while the stock is 20: waste 15, stock 20 -> 5.
  const task = await plannedTask(node, '15 Oat Milk were wasted');
  assert.deepEqual(task.steps[1].before, { stock: 20 });
  node.tasks.approve(task.id, { actor: 'tester' });
  // Before it runs, a sale of 15 arrives (stock 5). The plan's absolute "stock 5" would erase it.
  commitIntent({ db: node.db, replicator: node.replicator }, [{ op: 'INSERT', table: 'stock_movements', data: { item_sku: 'OAT-01', change: -15, reason: 'sale' } }]);
  const result = node.tasks.dispatchExecution(task.id);
  assert.equal(result.status, 'FAILED');
  assert.match(result.error, /^Step 2: "Oat Milk" changed after the plan was made: stock is 5 on this copy, the plan expected 20\. Plan the request again$/);
  assert.equal(node.db.prepare("SELECT stock FROM items WHERE sku = 'OAT-01'").get().stock, 5, 'the sale is kept');
  assert.equal(node.db.prepare("SELECT COUNT(*) AS n FROM stock_movements WHERE reason = 'waste'").get().n, 0);
  assert.deepEqual(result.steps.map((s) => s.status), ['rolled_back', 'failed']);

  // Unchanged rows pass: the same kind of plan made now goes through.
  const again = await plannedTask(node, '3 Oat Milk were wasted');
  node.tasks.approve(again.id, { actor: 'tester' });
  assert.equal(node.tasks.dispatchExecution(again.id).status, 'COMPLETED');
  assert.equal(node.db.prepare("SELECT stock FROM items WHERE sku = 'OAT-01'").get().stock, 2);
});

test('a plan with no operations completes without approval (read-only reply)', async () => {
  const node = makeNode({ modelReplies: [{ summary: 'There are no suppliers yet.', operations: [] }] });
  const task = await plannedTask(node, 'Which suppliers do we have?');
  assert.equal(task.status, 'COMPLETED');
  assert.equal(task.result.readOnly, true);
});

test('AUTO_APPROVE_LOW_RISK approves insert-only plans but never deletes', async () => {
  const node = makeNode({
    options: { autoApproveLowRisk: true, autoExecuteOnApprove: true },
    modelReplies: [{ summary: 'x', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'Auto' } }] }],
  });
  const t1 = await plannedTask(node, 'make category Auto');
  await waitFor(() => node.tasks.get(t1.id).status === 'COMPLETED', { message: 'auto execution' });
  assert.equal(node.tasks.get(t1.id).decided_by, 'policy:auto-approve-low-risk');

  const t2 = await plannedTask(node, 'delete category Auto'); // template, high risk
  assert.equal(t2.status, 'AWAITING_APPROVAL');
  assert.equal(t2.risk_level, 'high');
});

test('audit chain detects tampering', () => {
  const node = makeNode();
  node.audit.append({ action: 'A' });
  node.audit.append({ action: 'B' });
  assert.equal(node.audit.verify().ok, true);
  node.db.exec('DROP TRIGGER audit_no_update');
  node.db.prepare("UPDATE audit_events SET actor = 'mallory' WHERE action = 'A'").run();
  assert.equal(node.audit.verify().ok, false);
});

test('an execution cut off by a restart is failed at start-up, with nothing written', async () => {
  const node = makeNode({
    modelReplies: [{ summary: 'x', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'Tools' } }] }],
  });
  const task = await plannedTask(node, 'Add a Tools category');
  node.tasks.approve(task.id, { actor: 'tester' });
  // Simulate a stop between "EXECUTING" and the commit.
  node.db.prepare("UPDATE tasks SET status = 'EXECUTING', executor_node = ? WHERE id = ?").run(node.nodeId, task.id);

  assert.equal(node.tasks.recoverInterrupted(), 1);
  const after = node.tasks.get(task.id);
  assert.equal(after.status, 'FAILED');
  assert.match(after.error, /no changes were written/);
  assert.ok(after.steps.every((s) => s.status === 'rolled_back'));
  assert.equal(count(node.db, 'categories'), 0);
  assert.equal(node.audit.verify().ok, true);
  assert.equal(node.tasks.recoverInterrupted(), 0, 'idempotent');
});
