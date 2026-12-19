import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startServer } from '../src/server.js';
import { openDatabase } from '../src/db/database.js';
import { MemoryNetwork, MemoryTransport } from '../src/p2p/transport.js';
import { silentLogger } from '../src/logger.js';
import { mockClient, waitFor, testConfig } from './helpers.js';

async function boot(role, replies = [], extra = {}) {
  const client = Object.assign(mockClient(replies), {
    listModels: async () => ({ available: true, models: [{ name: 'mock-model' }], error: null }),
    version: async () => 'mock',
    host: 'mock://ollama',
  });
  const running = await startServer(testConfig(`${role}-api`, role, { API_PORT: '0', HOST: '127.0.0.1', SERVE_DASHBOARDS: 'false', ...extra }), {
    transport: new MemoryTransport(new MemoryNetwork(), `peer-${role}`),
    modelClient: client,
    logger: silentLogger,
    db: openDatabase(':memory:'),
  });
  const base = `http://127.0.0.1:${running.port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-operator': 'api-test' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return { running, base, call };
}

test('REST lifecycle: submit, plan, approve, execute, read data and audit', async () => {
  const { running, call } = await boot('peer', [{
    summary: 'Add stationery',
    operations: [
      { op: 'INSERT', table: 'categories', data: { name: 'Stationery' } },
      { op: 'INSERT', table: 'items', data: { name: 'Pencil', sku: 'PEN-1', price: 0.5, stock: 100, category: 'Stationery' } },
    ],
  }]);
  try {
    const created = await call('POST', '/api/tasks', { prompt: 'Add a stationery category with pencils' });
    assert.equal(created.status, 201);
    const id = created.body.task.id;
    await waitFor(async () => (await call('GET', `/api/tasks/${id}`)).body.task.status === 'AWAITING_APPROVAL');

    const early = await call('POST', `/api/tasks/${id}/execute`);
    assert.equal(early.status, 409, 'cannot execute before approval');

    const approved = await call('POST', `/api/tasks/${id}/approve`, { note: 'looks right' });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.task.status, 'COMPLETED');
    assert.equal(approved.body.task.decided_by, 'api-test');

    const again = await call('POST', `/api/tasks/${id}/approve`);
    assert.equal(again.status, 409);

    const items = await call('GET', '/api/data/items');
    assert.equal(items.body.rows[0].category_name, 'Stationery');

    const detail = await call('GET', `/api/tasks/${id}`);
    assert.ok(detail.body.activity.length >= 5);
    assert.ok(detail.body.audit.some((a) => a.action === 'TASK_APPROVED'));

    const audit = await call('GET', '/api/audit');
    assert.equal(audit.body.integrity.ok, true);

    const status = await call('GET', '/api/status');
    assert.equal(status.body.counts.items, 1);
    assert.equal(status.body.role, 'peer');
  } finally {
    await running.stop();
  }
});

test('fast path: valid direct changes commit; invalid ones return 422 with reasons', async () => {
  const { running, call } = await boot('executor');
  try {
    const ok = await call('POST', '/api/mutations', { operations: [{ op: 'INSERT', table: 'categories', data: { name: 'Direct' } }] });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.applied, 1);
    assert.ok(ok.body.validationMs < 50);

    const bad = await call('POST', '/api/mutations', { operations: [{ op: 'INSERT', table: 'items', data: { name: 'X', sku: 'X-1', price: -1, category: 'Direct' } }] });
    assert.equal(bad.status, 422);
    assert.equal(bad.body.error.code, 'VALIDATION_FAILED');
    assert.match(bad.body.error.message, /greater than 0/);
  } finally {
    await running.stop();
  }
});

test('role guard over HTTP: planner gets 403 for writes; executor gets 403 for planning', async () => {
  const planner = await boot('planner');
  const executor = await boot('executor');
  try {
    const write = await planner.call('POST', '/api/mutations', { operations: [{ op: 'INSERT', table: 'categories', data: { name: 'X' } }] });
    assert.equal(write.status, 403);
    assert.equal(write.body.error.code, 'ROLE_FORBIDDEN');
    const plan = await executor.call('POST', '/api/tasks', { prompt: 'plan something' });
    assert.equal(plan.status, 403);
  } finally {
    await planner.running.stop();
    await executor.running.stop();
  }
});

test('input errors: empty prompt 400, unknown task 404, bad JSON 400', async () => {
  const { running, call, base } = await boot('peer');
  try {
    assert.equal((await call('POST', '/api/tasks', { prompt: '  ' })).status, 400);
    assert.equal((await call('GET', '/api/tasks/does-not-exist')).status, 404);
    const res = await fetch(`${base}/api/tasks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
    assert.equal(res.status, 400);
  } finally {
    await running.stop();
  }
});

test('MESH_API_KEY protects actions but not reads', async () => {
  const { running, call, base } = await boot('peer', [], { MESH_API_KEY: 'k3y' });
  try {
    const status = await call('GET', '/api/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.api_key_required, true, 'dashboards use this to show the key field');
    assert.equal((await call('POST', '/api/tasks', { prompt: 'x' })).status, 401);
    const res = await fetch(`${base}/api/mutations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'k3y' },
      body: JSON.stringify({ operations: [{ op: 'INSERT', table: 'categories', data: { name: 'Keyed' } }] }),
    });
    assert.equal(res.status, 201);
  } finally {
    await running.stop();
  }
});

test('WebSocket pushes hello, task and activity events', async () => {
  const { running, call } = await boot('peer', [{ summary: 'x', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'Live' } }] }]);
  const ws = new WebSocket(`ws://127.0.0.1:${running.port}/ws`);
  const received = [];
  ws.on('message', (data) => received.push(JSON.parse(data)));
  try {
    await waitFor(() => received.some((m) => m.type === 'hello'), { message: 'hello' });
    await call('POST', '/api/tasks', { prompt: 'make category Live' });
    await waitFor(() => received.some((m) => m.type === 'task' && m.payload.status === 'AWAITING_APPROVAL'), { message: 'task event' });
    assert.ok(received.some((m) => m.type === 'activity' && m.payload.type === 'AGENT_PROPOSAL'));
  } finally {
    ws.close();
    await running.stop();
  }
});
