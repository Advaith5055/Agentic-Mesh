import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMeshNode } from '../src/node.js';
import { openDatabase } from '../src/db/database.js';
import { MemoryNetwork, MemoryTransport, Topics } from '../src/p2p/transport.js';
import { mockClient, waitFor, count, testConfig } from './helpers.js';

async function startMesh(specs) {
  const network = new MemoryNetwork();
  const nodes = {};
  for (const [nodeId, role, replies = [], extra = {}] of specs) {
    const client = mockClient(replies);
    client.listModels = async () => ({ available: true, models: [{ name: 'mock-model' }], error: null });
    client.version = async () => 'mock';
    client.host = 'mock://ollama';
    nodes[nodeId] = createMeshNode(testConfig(nodeId, role, extra), {
      transport: new MemoryTransport(network, `peer-${nodeId}`),
      modelClient: client,
      db: openDatabase(':memory:'),
    });
  }
  for (const node of Object.values(nodes)) await node.start();
  // wait until everyone sees everyone online
  await waitFor(
    () => Object.values(nodes).every((n) => n.presence.online().length === specs.length - 1),
    { message: 'peers online' },
  );
  return { network, nodes, stop: () => Promise.all(Object.values(nodes).map((n) => n.stop())) };
}

const planCategory = (name) => ({ summary: `Create ${name}`, operations: [{ op: 'INSERT', table: 'categories', data: { name } }] });

test('end to end: planner plans, operator approves, executor commits, every replica converges', async () => {
  const mesh = await startMesh([
    ['planner-1', 'planner', [{
      summary: 'Tools with a hammer',
      operations: [
        { op: 'INSERT', table: 'categories', data: { name: 'Tools' } },
        { op: 'INSERT', table: 'items', data: { name: 'Hammer', sku: 'HAM-1', price: 12, stock: 4, category: 'Tools' } },
      ],
    }]],
    ['executor-1', 'executor'],
    ['peer-1', 'peer'],
  ]);
  try {
    const { 'planner-1': planner, 'executor-1': executor, 'peer-1': peer } = mesh.nodes;
    const task = planner.submitTask('Add a Tools category with a hammer');
    await waitFor(() => planner.tasks.get(task.id).status === 'AWAITING_APPROVAL', { message: 'awaiting approval' });
    await waitFor(() => executor.tasks.get(task.id)?.status === 'AWAITING_APPROVAL', { message: 'executor mirror' });

    planner.tasks.approve(task.id, { actor: 'tester' });
    await waitFor(() => planner.tasks.get(task.id).status === 'COMPLETED', { message: 'planner sees completion' });

    assert.equal(executor.tasks.get(task.id).executor_node, 'executor-1');
    await waitFor(() => count(peer.db, 'items') === 1 && count(planner.db, 'items') === 1, { message: 'replication' });
    const snapshot = (n) => JSON.stringify(n.db.prepare('SELECT * FROM items').all());
    assert.equal(snapshot(planner), snapshot(executor));
    assert.equal(snapshot(peer), snapshot(executor));
    assert.deepEqual(peer.replicator.getClock(), { 'executor-1': 2 });

    const types = new Set(planner.activity.list({ taskId: task.id }).map((e) => `${e.node_id}:${e.type}`));
    assert.ok(types.has('planner-1:AGENT_PROPOSAL'));
    assert.ok(types.has('executor-1:EXECUTION_STARTED'), 'executor events reach the planner');
    assert.ok(types.has('executor-1:TASK_COMPLETED'));
  } finally {
    await mesh.stop();
  }
});

test('planner nodes cannot write directly (invariant 1)', async () => {
  const mesh = await startMesh([['planner-1', 'planner'], ['executor-1', 'executor']]);
  try {
    assert.throws(
      () => mesh.nodes['planner-1'].submitMutations([{ op: 'INSERT', table: 'categories', data: { name: 'Nope' } }]),
      (e) => e.status === 403,
    );
    assert.equal(count(mesh.nodes['planner-1'].db, 'categories'), 0);
  } finally {
    await mesh.stop();
  }
});

test('reordered delivery: an item that arrives before its category waits in the hold-back queue', async () => {
  const mesh = await startMesh([['alpha', 'peer'], ['delta', 'peer']]);
  try {
    const { alpha, delta } = mesh.nodes;
    // delay alpha's first transaction to delta by 150 ms
    let delayed = false;
    mesh.network.delayFor = (from, to, topic, msg) => {
      if (topic === Topics.TRANSACTIONS && to === 'peer-delta' && msg.op?.table === 'categories' && !delayed) {
        delayed = true;
        return 150;
      }
      return 0;
    };
    alpha.submitMutations([{ op: 'INSERT', table: 'categories', data: { name: 'Tools' } }]);
    alpha.submitMutations([{ op: 'INSERT', table: 'items', data: { name: 'Saw', sku: 'SAW-1', price: 8, category: 'Tools' } }]);
    await waitFor(() => delta.replicator.holdback.size === 1, { message: 'item queued' });
    await waitFor(() => count(delta.db, 'items') === 1, { message: 'item applied after category' });
    assert.equal(count(delta.db, 'mesh_conflicts'), 0);
  } finally {
    await mesh.stop();
  }
});

test('partition and heal: both sides keep writing and converge through anti-entropy', async () => {
  const mesh = await startMesh([['alpha', 'peer'], ['bravo', 'peer'], ['charlie', 'peer']]);
  try {
    const { alpha, bravo, charlie } = mesh.nodes;
    mesh.network.partition(['peer-alpha'], ['peer-bravo', 'peer-charlie']);
    for (let i = 0; i < 5; i++) alpha.submitMutations([{ op: 'INSERT', table: 'categories', data: { name: `A${i}` } }]);
    for (let i = 0; i < 3; i++) bravo.submitMutations([{ op: 'INSERT', table: 'categories', data: { name: `B${i}` } }]);
    await waitFor(() => count(charlie.db, 'categories') === 3, { message: 'charlie sees bravo' });
    assert.equal(count(charlie.db, 'categories'), 3, 'alpha is cut off');

    mesh.network.heal();
    await waitFor(() => [alpha, bravo, charlie].every((n) => count(n.db, 'categories') === 8), { message: 'convergence', timeout: 5000 });
    const names = (n) => n.db.prepare('SELECT name FROM categories ORDER BY name').all().map((r) => r.name).join(',');
    assert.equal(names(alpha), names(bravo));
    assert.equal(names(bravo), names(charlie));
    assert.equal(count(alpha.db, 'mesh_log'), 8, 'no duplicates');
  } finally {
    await mesh.stop();
  }
});

test('approved work waits for an executor and is dispatched when one comes online', async () => {
  const network = new MemoryNetwork();
  const client = mockClient([planCategory('Late')]);
  const planner = createMeshNode(testConfig('planner-1', 'planner'), {
    transport: new MemoryTransport(network, 'peer-planner'),
    modelClient: Object.assign(client, { listModels: async () => ({ available: true, models: [] }), version: async () => null, host: 'mock' }),
    db: openDatabase(':memory:'),
  });
  await planner.start();
  let executor;
  try {
    const task = planner.submitTask('make category Late');
    await waitFor(() => planner.tasks.get(task.id).status === 'AWAITING_APPROVAL');
    planner.tasks.approve(task.id);
    assert.equal(planner.tasks.get(task.id).status, 'APPROVED');
    assert.ok(planner.tasks.pendingDispatch.has(task.id));

    executor = createMeshNode(testConfig('executor-1', 'executor'), {
      transport: new MemoryTransport(network, 'peer-executor'),
      db: openDatabase(':memory:'),
    });
    await executor.start();
    await waitFor(() => planner.tasks.get(task.id).status === 'COMPLETED', { message: 'dispatched after executor joined' });
  } finally {
    await planner.stop();
    await executor?.stop();
  }
});

test('a validator node independently re-checks proposals and votes', async () => {
  const mesh = await startMesh([
    ['planner-1', 'planner', [planCategory('Garden')]],
    ['validator-1', 'validator'],
  ]);
  try {
    const { 'planner-1': planner } = mesh.nodes;
    const task = planner.submitTask('make category Garden');
    await waitFor(
      () => planner.activity.list({ taskId: task.id }).some((e) => e.node_id === 'validator-1' && e.type === 'AGENT_VERIFICATION'),
      { message: 'validator vote' },
    );
    const vote = planner.activity.list({ taskId: task.id }).find((e) => e.node_id === 'validator-1');
    assert.equal(vote.data.vote, 'pass');
    assert.equal(count(mesh.nodes['validator-1'].db, 'categories'), 0, 'validator never writes');
  } finally {
    await mesh.stop();
  }
});

test('presence reports offline peers', async () => {
  const mesh = await startMesh([['alpha', 'peer'], ['bravo', 'peer']]);
  try {
    mesh.network.partition(['peer-alpha'], ['peer-bravo']);
    await waitFor(() => mesh.nodes.alpha.presence.list()[0].status === 'reconnecting', { message: 'reconnecting' });
    await waitFor(() => mesh.nodes.alpha.presence.list()[0].status === 'offline', { message: 'offline', timeout: 4000 });
  } finally {
    await mesh.stop();
  }
});
