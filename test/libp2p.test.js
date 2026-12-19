/**
 * Smoke test over real libp2p (TCP + Noise + Yamux + GossipSub) on localhost. mDNS is off and
 * the nodes find each other through PEERS, the same setting used between laptops.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createMeshNode } from '../src/node.js';
import { waitFor, count, testConfig } from './helpers.js';

const freePort = () =>
  new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

test('two nodes replicate a write over libp2p GossipSub', { timeout: 30_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-mesh-p2p-'));
  const [pa, pb] = [await freePort(), await freePort()];
  const mk = (id, port, peerPort) =>
    createMeshNode(
      testConfig(id, 'peer', {
        DATA_DIR: path.join(tmp, id),
        P2P_HOST: '127.0.0.1',
        P2P_PORT: String(port),
        MDNS_ENABLED: 'false',
        PEERS: `127.0.0.1:${peerPort}`,
        HEARTBEAT_MS: '500',
      }),
    );
  const a = mk('alpha', pa, pb);
  const b = mk('bravo', pb, pa);
  try {
    await a.start();
    await b.start();
    await waitFor(() => a.presence.online().length === 1 && b.presence.online().length === 1, { timeout: 15_000, message: 'heartbeats over libp2p' });

    a.submitMutations([{ op: 'INSERT', table: 'categories', data: { name: 'Over the wire' } }]);
    await waitFor(() => count(b.db, 'categories') === 1, { timeout: 10_000, message: 'gossip delivery' });
    assert.deepEqual(b.replicator.getClock(), { alpha: 1 });

    const peerIdFile = path.join(tmp, 'alpha', 'peer-key.bin');
    assert.ok(fs.existsSync(peerIdFile), 'peer identity persisted for stable peer ids');
  } finally {
    await a.stop();
    await b.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
