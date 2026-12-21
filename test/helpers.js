import { openDatabase } from '../src/db/database.js';
import { loadConfig } from '../src/config.js';
import { Replicator } from '../src/mesh/replication.js';
import { resolveIntent } from '../src/db/resolver.js';
import { ActivityLog } from '../src/agents/activity.js';
import { AuditLog } from '../src/mesh/audit.js';
import { TaskService } from '../src/mesh/workflow.js';
import { Planner } from '../src/agents/planner.js';
import { createMeshNode } from '../src/node.js';
import { MemoryNetwork, MemoryTransport } from '../src/p2p/transport.js';

export const SECRET = 'test-secret';

export function makeReplica(nodeId) {
  const db = openDatabase(':memory:');
  const replicator = new Replicator({ db, nodeId });
  return { db, replicator, nodeId };
}

/** Resolve intent ops against the node's own DB and commit them locally. */
export function commitIntent(replica, intents) {
  // Resolve each intent after the previous one is committed so later steps can see earlier rows.
  const envelopes = [];
  for (const intent of intents) {
    const ops = resolveIntent(replica.db, intent).map((r) => r.op);
    envelopes.push(...replica.replicator.commitLocal(ops));
  }
  return envelopes;
}

export const seedCategory = (replica, name = 'Beverages') =>
  commitIntent(replica, [{ op: 'INSERT', table: 'categories', data: { name } }]);

export const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(predicate, { timeout = 5000, interval = 20, message = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await predicate()) return;
    await wait(interval);
  }
  throw new Error(`Timed out waiting for ${message}`);
}

/** A full set of node services on an in-memory database with a scripted model. */
export function makeNode({ nodeId = 'alpha', role = 'peer', modelReplies = [], options = {} } = {}) {
  const db = openDatabase(':memory:');
  const replicator = new Replicator({ db, nodeId });
  const activity = new ActivityLog({ db, nodeId, role });
  const audit = new AuditLog({ db, nodeId });
  const client = mockClient(modelReplies);
  const planner = new Planner({ db, client, activity, maxSteps: 12 });
  const published = [];
  const tasks = new TaskService({
    db, nodeId, role, secret: SECRET, replicator, activity, audit, planner,
    publish: (m) => published.push(m),
    options: { autoExecuteOnApprove: false, ...options },
  });
  return { db, replicator, activity, audit, tasks, planner, client, published, nodeId };
}

export function mockClient(replies) {
  const queue = [...replies];
  return {
    model: 'mock-model',
    calls: [],
    async chatJson(args) {
      this.calls.push(args);
      const next = queue.shift();
      if (!next) throw new Error('mock model has no reply queued');
      if (next instanceof Error) throw next;
      return { json: next, text: JSON.stringify(next), latencyMs: 5, promptTokens: 100, completionTokens: 20, attempts: 1 };
    },
  };
}


/** Node config for tests: fast timers, a shared secret and an Ollama host that is never contacted. */
export function testConfig(nodeId, role, extra = {}) {
  return loadConfig(
    {
      NODE_ID: nodeId,
      NODE_ROLE: role,
      MESH_SECRET: 'shared-test-secret',
      HEARTBEAT_MS: '100',
      SYNC_INTERVAL_MS: '300',
      PEER_ONLINE_MS: '1000',
      PEER_OFFLINE_MS: '2000',
      OLLAMA_HEALTH_INTERVAL_MS: '600000',
      OLLAMA_HOST: 'http://127.0.0.1:9', // never contacted: tests use a mock model
      ...extra,
    },
    { readEnvFiles: false },
  );
}


/** Starts nodes on one in-memory network: specs are [nodeId, role, modelReplies?, envOverrides?]. */
export async function startMesh(specs) {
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
