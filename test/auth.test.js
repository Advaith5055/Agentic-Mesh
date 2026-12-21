import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { mockClient, testConfig, waitFor } from './helpers.js';
import { startServer } from '../src/server.js';
import { openDatabase } from '../src/db/database.js';
import { MemoryNetwork, MemoryTransport } from '../src/p2p/transport.js';
import { silentLogger } from '../src/logger.js';
import { createAuth, hashPassword, meshCallToken, requiredRole, OperatorStore, AuthError } from '../src/api/auth.js';

const SECRET = 'a-long-private-secret-for-tests';

test('accounts: scrypt hashes with a salt each, names without regard to case, clear refusals', () => {
  const db = openDatabase(':memory:');
  const store = new OperatorStore(db);
  assert.equal(store.count(), 0);
  store.add('Asha', 'correct horse battery', 'admin');
  store.add('lab viewer', 'another-password', 'viewer');
  assert.deepEqual(store.list().map((o) => [o.name, o.role]), [['Asha', 'admin'], ['lab viewer', 'viewer']]);

  const row = db.prepare("SELECT salt, hash FROM operators WHERE name = 'Asha'").get();
  assert.equal(row.hash.length, 128);
  assert.notEqual(row.hash, hashPassword('correct horse battery', 'some-other-salt').hash, 'the salt matters');
  assert.ok(!JSON.stringify(row).includes('correct horse'), 'the password itself is not stored');

  assert.deepEqual(store.check('asha', 'correct horse battery'), { name: 'Asha', role: 'admin' });
  assert.equal(store.check('Asha', 'wrong'), null);
  assert.equal(store.check('nobody', 'correct horse battery'), null);

  assert.throws(() => store.add('ASHA', 'yet-another-password'), (e) => e instanceof AuthError && e.code === 'EXISTS');
  assert.throws(() => store.add('Ben', 'short'), (e) => e.code === 'WEAK_PASSWORD');
  assert.throws(() => store.add('Ben', 'long-enough-password', 'root'), (e) => e.code === 'BAD_ROLE');
  assert.throws(() => store.add('<script>', 'long-enough-password'), (e) => e.code === 'BAD_NAME');
  store.setPassword('asha', 'a-new-password-here');
  assert.equal(store.check('Asha', 'correct horse battery'), null);
  assert.ok(store.check('Asha', 'a-new-password-here'));
  assert.equal(store.remove('Asha'), true);
  assert.equal(store.remove('Asha'), false);
});

test('sessions: signed, expiring, tied to the account as it is now; too many wrong passwords are slowed down', () => {
  const db = openDatabase(':memory:');
  let clock = Date.parse('2026-12-19T12:00:00Z');
  const auth = createAuth({ db, secret: SECRET, sessionHours: 12, now: () => clock });
  assert.equal(auth.required(), false, 'off until the first account exists');
  auth.store.add('Asha', 'correct horse battery', 'operator');
  assert.equal(auth.required(), true);

  const session = auth.login('asha', 'correct horse battery');
  assert.equal(session.expires_at, '2026-12-20T00:00:00.000Z');
  assert.deepEqual(auth.authenticate(`Bearer ${session.token}`), { name: 'Asha', role: 'operator', expires_at: session.expires_at, via: 'session' });

  const [body, signature] = session.token.split('.');
  const forged = Buffer.from(JSON.stringify({ n: 'Asha', exp: clock + 9e9 })).toString('base64url');
  assert.equal(auth.verify(`${forged}.${signature}`), null, 'a changed token fails');
  assert.equal(auth.verify(`${body}.${signature}x`), null);
  assert.equal(createAuth({ db, secret: 'a-different-secret-entirely', now: () => clock }).verify(session.token), null, 'another secret does not accept it');
  assert.equal(auth.authenticate(session.token), null, 'needs the Bearer scheme');

  auth.store.setRole('Asha', 'viewer');
  assert.equal(auth.verify(session.token).role, 'viewer', 'a role change applies to sessions that already exist');
  clock += 12 * 3_600_000 + 1;
  assert.equal(auth.verify(session.token), null, 'expired');
  clock -= 3_600_000;
  auth.store.remove('Asha');
  assert.equal(auth.verify(session.token), null, 'a removed operator is out at once');

  auth.store.add('Ben', 'long-enough-password');
  for (let i = 0; i < 5; i++) assert.throws(() => auth.login('Ben', 'guess'), (e) => e.status === 401);
  assert.throws(() => auth.login('Ben', 'long-enough-password'), (e) => e.status === 429, 'even the right password waits after five wrong ones');
  clock += 5 * 60_000 + 1;
  assert.ok(auth.login('Ben', 'long-enough-password').token);

  // Another node of the same mesh: a signed timestamp, good for a minute.
  assert.equal(auth.authenticate(`Mesh ${meshCallToken(SECRET, clock)}`, { claimedName: 'Scenario runner' }).role, 'admin');
  assert.equal(auth.authenticate(`Mesh ${meshCallToken(SECRET, clock - 120_000)}`), null);
  assert.equal(auth.authenticate(`Mesh ${meshCallToken('a-different-secret-entirely', clock)}`), null);

  assert.equal(requiredRole('GET', '/api/tasks'), 'viewer');
  assert.equal(requiredRole('POST', '/api/tasks'), 'operator');
  assert.equal(requiredRole('POST', '/api/faults'), 'admin');
  assert.equal(requiredRole('POST', '/api/scenarios/partition/run'), 'admin');
  assert.equal(requiredRole('POST', '/api/storage/archive'), 'admin');
});

async function boot(extra = {}) {
  const client = Object.assign(mockClient([{ summary: 'x', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'Signed' } }] }]), {
    listModels: async () => ({ available: true, models: [{ name: 'mock-model' }], error: null }), version: async () => 'mock', host: 'mock://ollama',
  });
  const running = await startServer(testConfig('auth-node', 'peer', { API_PORT: '0', HOST: '127.0.0.1', SERVE_DASHBOARDS: 'false', MESH_SECRET: SECRET, AGENT_DIALOGUE: 'false', ...extra }), {
    transport: new MemoryTransport(new MemoryNetwork(), 'peer-auth'), modelClient: client, logger: silentLogger, db: openDatabase(':memory:'),
  });
  const base = `http://127.0.0.1:${running.port}`;
  const call = async (method, route, { body, token, headers = {} } = {}) => {
    const res = await fetch(base + route, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const socketCloses = (query) =>
    new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${running.port}/ws${query}`);
      ws.on('message', (data) => {
        resolve({ hello: JSON.parse(data).type });
        ws.close();
      });
      ws.on('close', (code) => resolve({ code }));
      ws.on('error', () => {});
    });
  return { running, node: running.node, call, socketCloses };
}

test('REST: without accounts the node is open as before; with one, every call needs a session and roles are enforced', async () => {
  const { running, node, call, socketCloses } = await boot();
  try {
    assert.deepEqual((await call('GET', '/api/session')).body.required, false);
    assert.equal((await call('GET', '/api/status')).status, 200);
    assert.equal((await call('POST', '/api/login', { body: { name: 'x', password: 'y' } })).status, 409);

    node.auth.store.add('Asha', 'correct horse battery', 'admin');
    node.auth.store.add('Ben', 'long-enough-password', 'operator');
    node.auth.store.add('Vee', 'view-only-password', 'viewer');

    assert.equal((await call('GET', '/api/health')).status, 200, 'health stays open');
    const closed = await call('GET', '/api/status');
    assert.equal(closed.status, 401);
    assert.equal(closed.body.error.code, 'SIGN_IN_REQUIRED');
    assert.equal((await call('GET', '/api/export/items.csv')).status, 401, 'exports too');
    const info = (await call('GET', '/api/session')).body;
    assert.deepEqual([info.required, info.operator, info.node.name], [true, null, node.config.nodeName]);

    assert.equal((await call('POST', '/api/login', { body: { name: 'Ben', password: 'nope' } })).status, 401);
    const ben = (await call('POST', '/api/login', { body: { name: 'ben', password: 'long-enough-password' } })).body;
    const vee = (await call('POST', '/api/login', { body: { name: 'Vee', password: 'view-only-password' } })).body;
    const asha = (await call('POST', '/api/login', { body: { name: 'Asha', password: 'correct horse battery' } })).body;
    assert.deepEqual([ben.name, ben.role], ['Ben', 'operator']);
    assert.deepEqual((await call('GET', '/api/session', { token: ben.token })).body.operator.name, 'Ben');

    // viewer: reads only
    assert.equal((await call('GET', '/api/tasks', { token: vee.token })).status, 200);
    const refused = await call('POST', '/api/tasks', { token: vee.token, body: { prompt: 'Add a Signed category' } });
    assert.equal(refused.status, 403);
    assert.match(refused.body.error.message, /viewer\) can only view/);

    // operator: works, and the audit trail has the signed-in name, whatever the browser claims
    const made = await call('POST', '/api/tasks', { token: ben.token, body: { prompt: 'Add a Signed category' }, headers: { 'x-operator': 'Someone Else' } });
    assert.equal(made.status, 201);
    assert.equal(node.db.prepare("SELECT actor FROM audit_events WHERE action = 'TASK_CREATED'").get().actor, 'Ben');
    await waitFor(async () => (await call('GET', `/api/tasks/${made.body.task.id}`, { token: ben.token })).body.task.status === 'AWAITING_APPROVAL', { message: 'planned' });
    assert.equal((await call('POST', `/api/tasks/${made.body.task.id}/approve`, { token: ben.token, body: {} })).status, 200);
    assert.equal(node.db.prepare("SELECT decided_by FROM tasks WHERE id = ?").get(made.body.task.id).decided_by, 'Ben');

    // admin only: the fault switch
    assert.equal((await call('POST', '/api/faults', { token: ben.token, body: { isolate: 5 } })).status, 403);
    assert.equal((await call('POST', '/api/faults', { token: asha.token, body: { isolate: 5 } })).status, 200);
    assert.equal((await call('POST', '/api/faults', { headers: { authorization: `Mesh ${meshCallToken(SECRET)}`, 'x-operator': 'Scenario runner' }, body: { heal: true } })).status, 200, 'another node of the mesh');
    assert.equal((await call('POST', '/api/faults', { headers: { authorization: `Mesh ${meshCallToken('not-the-secret-at-all')}` }, body: { heal: true } })).status, 401);

    // live feed
    assert.deepEqual(await socketCloses(''), { code: 4401 });
    assert.deepEqual(await socketCloses(`?token=${encodeURIComponent(ben.token)}`), { hello: 'hello' });

    const actions = node.db.prepare("SELECT action, actor FROM audit_events WHERE action LIKE 'OPERATOR_%' OR action LIKE 'SIGN_IN_%' ORDER BY seq").all().map((r) => `${r.action}:${r.actor}`);
    assert.deepEqual(actions, ['SIGN_IN_FAILED:unknown', 'OPERATOR_SIGNED_IN:Ben', 'OPERATOR_SIGNED_IN:Vee', 'OPERATOR_SIGNED_IN:Asha', 'OPERATOR_REFUSED:Vee', 'OPERATOR_REFUSED:Ben']);

    node.auth.store.remove('Ben');
    assert.equal((await call('GET', '/api/tasks', { token: ben.token })).status, 401, 'removed while signed in');
    assert.match(node.status().warnings.join(' '), /^(?!.*session could be forged)/, 'a private secret: no forgery warning');
  } finally {
    await running.stop();
  }
});

test('with the development secret and sign-in on, the node says sessions could be forged', async () => {
  const { running, node } = await boot({ MESH_SECRET: 'agentic-mesh-dev-secret' });
  try {
    assert.match(node.status().warnings.join(' '), /MESH_SECRET is the development default\. Set/);
    node.auth.store.add('Asha', 'correct horse battery', 'admin');
    assert.match(node.status().warnings.join(' '), /sign-in is on, but MESH_SECRET is the development default, so a session could be forged/i);
  } finally {
    await running.stop();
  }
});
